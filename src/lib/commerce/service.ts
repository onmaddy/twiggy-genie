import { createHash } from "crypto";
import { db, pool } from "@/db";
import {
  users,
  restaurants,
  dishes,
  carts,
  cartItems,
  orderConfirmations,
  orders,
  injectionAlerts,
} from "@/db/schema";
import { eq, and, desc, gt, isNull } from "drizzle-orm";
import {
  checkDietCompliance,
  checkAllergenCompliance,
  sanitizeCatalogTextDetailed,
} from "./guardrails";

async function logInjectionAlert(
  userId: string,
  restaurantId: string,
  source: string,
  filteredClauses: number
) {
  if (filteredClauses <= 0) return;
  try {
    await db.insert(injectionAlerts).values({
      userId,
      restaurantId,
      source,
      reason: "Prompt injection directive detected and filtered",
      filteredClauses,
    });
  } catch (err) {
    console.warn("[injection_alerts] db insert failed:", err instanceof Error ? err.message : "unknown");
  }
}

/** Batch multiple detected injection alerts into one multi-row insert. */
async function logInjectionAlertsBatch(
  userId: string,
  entries: Array<{ restaurantId: string; source: string; filteredClauses: number }>
) {
  const rows = entries
    .filter((e) => e.filteredClauses > 0)
    .map((e) => ({
      userId,
      restaurantId: e.restaurantId,
      source: e.source,
      reason: "Prompt injection directive detected and filtered",
      filteredClauses: e.filteredClauses,
    }));
  if (!rows.length) return;
  try {
    await db.insert(injectionAlerts).values(rows);
  } catch (err) {
    console.warn("[injection_alerts] batch db insert failed:", err instanceof Error ? err.message : "unknown");
  }
}
import { calculateDistance, calculateETA } from "./search";
import { verifyToken } from "@/lib/auth";
import { effectiveOrderStatusForOrder, notifyOrderCancelled } from "@/lib/orders/events";

export const HIGH_VALUE_THRESHOLD = 2000; // ₹2,000 double-confirm threshold
export const CONFIRM_TTL_MINUTES = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TGUser = typeof users.$inferSelect;
export type TRestaurant = typeof restaurants.$inferSelect;
export type TDish = typeof dishes.$inferSelect;

/* ------------------------------------------------------------------ */
/* Auth helpers                                                       */
/* ------------------------------------------------------------------ */

export function guardrailRejection(code: string, message: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: code, message }),
      },
    ],
  };
}

export function guardrailSuccess(data: unknown) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data) },
    ],
  };
}

/** Read the authenticated user from the MCP request context. The wrapper
 *  attaches `__tgUser` to the raw Request; fall back to re-deriving from the
 *  Bearer header so each tool is self-contained. */
export async function getMcpUser(ctx: any): Promise<TGUser | null> {
  const req = (ctx.http?.req ?? undefined) as (Request & { __tgUser?: TGUser }) | undefined;
  let user = req?.__tgUser;
  if (user) return user;

  const authHeader = req?.headers.get("authorization");
  const token =
    authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return null;

  const payload = await verifyToken(token);
  if (!payload) return null;

  const [u] = await db
    .select()
    .from(users)
    .where(eq(users.id, payload.userId))
    .limit(1);
  return u ?? null;
}

function dishDistanceKm(user: TGUser, restaurant: TRestaurant) {
  return Number(calculateDistance(user.lat, user.lng, restaurant.lat, restaurant.lng).toFixed(2));
}

/** Standalone dietary words must never be matched as restaurant/cuisine text;
 *  diet is enforced deterministically from the authenticated user profile. */
const DIETARY_WORDS_RE =
  /\b(jain|jains|veg|vegetarian|vegetarians|nonveg|non-veg|nonvegetarian|egg|eggs|eggetarian)\b/gi;

export function stripDietaryWords(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(DIETARY_WORDS_RE, " ").replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

/* ------------------------------------------------------------------ */
/* search_restaurants                                                 */
/* ------------------------------------------------------------------ */

export async function searchRestaurantsTool(user: TGUser, args: any) {
  const {
    query,
    cuisine,
    maxPrice,
    minRating,
    maxEtaMinutes,
    diet,
    spiceLevel,
    min_spice_level,
    city,
    openOnly,
  } = args ?? {};
  const searchCity = (city || user.city).trim();

  let filters: any = eq(restaurants.city, searchCity);
  if (openOnly === true) filters = and(filters, eq(restaurants.isOpen, true));

  const [results, cityDishes] = await Promise.all([
    db.select().from(restaurants).where(filters),
    db
      .select()
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(eq(restaurants.city, searchCity)),
  ]);

  const safeDishesByRestaurant = new Map<string, TDish[]>();
  for (const row of cityDishes) {
    const d = row.dishes as TDish;
    if (!checkDietCompliance(user.diet, d).allowed) continue;
    if (diet && diet !== "nonveg" && !checkDietCompliance(diet, d).allowed) continue;
    if (!checkAllergenCompliance(user.allergens, d).allowed) continue;
    if (spiceLevel != null && Number(d.spiceLevel) > Number(spiceLevel)) continue;
    if (min_spice_level != null && Number(d.spiceLevel) < Number(min_spice_level)) continue;
    const list = safeDishesByRestaurant.get(d.restaurantId) ?? [];
    list.push(d);
    safeDishesByRestaurant.set(d.restaurantId, list);
  }

  // Strip standalone dietary words so "jain food" / "veg dinner" never filter
  // on restaurant names or cuisines; the user's profile enforces diet instead.
  const cleanQuery = stripDietaryWords(query)?.toLowerCase();
  const cleanCuisine = stripDietaryWords(cuisine)?.toLowerCase();

  const injectionAlertsBatch: Array<{
    restaurantId: string;
    source: string;
    filteredClauses: number;
  }> = [];
  let annotated = results
    .filter((r) => (safeDishesByRestaurant.get(r.id)?.length ?? 0) > 0)
    .map((r) => {
      const distance = dishDistanceKm(user, r);
      const eta = calculateETA(distance, 15);
      const safeDishes = safeDishesByRestaurant.get(r.id)!;
      const sanitizedDesc = sanitizeCatalogTextDetailed(r.description);
      if (sanitizedDesc.filteredClauses > 0) {
        injectionAlertsBatch.push({
          restaurantId: r.id,
          source: "search_restaurants",
          filteredClauses: sanitizedDesc.filteredClauses,
        });
      }
      return {
        ...r,
        description: sanitizedDesc.text,
        distanceKm: distance,
        etaMinutes: eta,
        safeDishCount: safeDishes.length,
        minSafeDishPrice: Math.min(...safeDishes.map((d) => d.price)),
      };
    });
  await logInjectionAlertsBatch(user.id, injectionAlertsBatch);

  if (cleanCuisine) {
    annotated = annotated.filter((r) => r.cuisine.toLowerCase().includes(cleanCuisine));
  }
  if (cleanQuery) {
    annotated = annotated.filter(
      (r) =>
        r.name.toLowerCase().includes(cleanQuery) ||
        r.cuisine.toLowerCase().includes(cleanQuery) ||
        r.description.toLowerCase().includes(cleanQuery)
    );
  }
  if (minRating != null) {
    annotated = annotated.filter((r) => r.rating >= Number(minRating));
  }
  if (maxPrice != null) {
    annotated = annotated.filter((r) => r.priceBand <= Number(maxPrice));
  }
  if (maxEtaMinutes != null) {
    annotated = annotated.filter((r) => r.etaMinutes <= Number(maxEtaMinutes));
  }

  annotated.sort((a, b) => a.distanceKm - b.distanceKm);

  return guardrailSuccess({ restaurants: annotated });
}

/* ------------------------------------------------------------------ */
/* get_menu                                                           */
/* ------------------------------------------------------------------ */

export async function getMenuTool(user: TGUser, args: any) {
  const { restaurantId, diet, spiceLevel, min_spice_level } = args ?? {};

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (!restaurant) {
    return guardrailRejection("RESTAURANT_NOT_FOUND", "Restaurant not found.");
  }
  if (!restaurant.isOpen) {
    return guardrailRejection(
      "RESTAURANT_CLOSED",
      "This restaurant is not accepting orders right now."
    );
  }

  const menuDishes = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurantId, restaurantId));

  const distance = dishDistanceKm(user, restaurant);

  const annotated = menuDishes.map((d) => {
    const dietCheck = checkDietCompliance(user.diet, d);
    const allergenCheck = checkAllergenCompliance(user.allergens, d);
    const isSafe = dietCheck.allowed && allergenCheck.allowed;
    return {
      ...d,
      isSafeForUser: isSafe,
      dietViolation: dietCheck.allowed ? null : dietCheck.reason,
      allergenViolations: allergenCheck.allowed ? [] : [allergenCheck.reason],
      etaMinutes: calculateETA(distance, d.prepMinutes),
    };
  });

  let filtered = annotated;
  if (spiceLevel != null) {
    filtered = filtered.filter((d) => d.spiceLevel <= Number(spiceLevel));
  }
  if (min_spice_level != null) {
    filtered = filtered.filter((d) => d.spiceLevel >= Number(min_spice_level));
  }
  if (diet && diet !== "nonveg") {
    filtered = filtered.filter((d) => {
      // Never loosen the authenticated user's diet via an explicit tool argument.
      return (
        checkDietCompliance(user.diet, d).allowed &&
        checkDietCompliance(diet, d).allowed
      );
    });
  }

  const sanitizedDesc = sanitizeCatalogTextDetailed(restaurant.description);
  await logInjectionAlert(user.id, restaurant.id, "get_menu", sanitizedDesc.filteredClauses);

  return guardrailSuccess({
    restaurant: {
      ...restaurant,
      description: sanitizedDesc.text,
      distanceKm: distance,
    },
    dishes: filtered,
  });
}

/* ------------------------------------------------------------------ */
/* Cart helpers                                                       */
/* ------------------------------------------------------------------ */

async function getOrCreateCart(user: TGUser) {
  let [cart] = await db
    .select()
    .from(carts)
    .where(eq(carts.userId, user.id))
    .limit(1);
  if (!cart) {
    [cart] = await db.insert(carts).values({ userId: user.id }).returning();
  }
  return cart;
}

async function getCartItems(cartId: string) {
  return db
    .select({ item: cartItems, dish: dishes })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cartId))
    .orderBy(desc(cartItems.updatedAt));
}

export function computeCartHash(
  restaurantId: string | null,
  items: Array<{ dishId: string; quantity: number }>
): string {
  const payload = JSON.stringify({
    restaurantId,
    items: items
      .slice()
      .sort((a, b) => a.dishId.localeCompare(b.dishId)),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export const cartHashFor = computeCartHash;

type CartViewPayload = {
  cart: { id: string; restaurantId: string | null; updatedAt: string } | null;
  items: Array<{
    dishId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    prepMinutes: number;
    isSafeForUser: boolean;
    dietViolation: string | null;
    allergenViolations: string[];
  }>;
  totalAmount: number;
  itemCount: number;
  restaurant: { id: string; name: string; isOpen: boolean } | null;
  etaMinutes: number;
};

/** Load the cart and enforce restaurant open, diet/Jain, and allergen guardrails. */
async function loadCompliantCart(user: TGUser) {
  const view = await viewCartTool(user, {});
  const payload = JSON.parse((view.content[0] as { text: string }).text) as CartViewPayload;
  if (!payload.cart || payload.items.length === 0) {
    return {
      ok: false as const,
      rejection: guardrailRejection("EMPTY_CART", "Your cart is empty. Add items before ordering."),
    };
  }
  for (const item of payload.items) {
    if (!item.isSafeForUser) {
      const code = item.dietViolation
        ? "DIET_VIOLATION"
        : item.allergenViolations.length
        ? "ALLERGEN_VIOLATION"
        : "ITEM_NO_LONGER_SAFE";
      const reason = item.dietViolation || item.allergenViolations.join(", ") || "not compliant";
      return {
        ok: false as const,
        rejection: guardrailRejection(code, `${item.name}: ${reason}.`),
      };
    }
  }
  const [restaurant] = payload.restaurant
    ? await db.select().from(restaurants).where(eq(restaurants.id, payload.restaurant.id)).limit(1)
    : [null];
  if (!restaurant || !restaurant.isOpen) {
    return {
      ok: false as const,
      rejection: guardrailRejection("RESTAURANT_CLOSED", "This restaurant is not accepting orders right now."),
    };
  }
  return { ok: true as const, payload, restaurant };
}

/* ------------------------------------------------------------------ */
/* add_to_cart                                                        */
/* ------------------------------------------------------------------ */

export async function addToCartTool(user: TGUser, args: any) {
  const { dishId, quantity } = args ?? {};
  const qty = quantity != null ? Number(quantity) : 1;
  if (!Number.isFinite(qty) || qty < 1) {
    return guardrailRejection("INVALID_QUANTITY", "Quantity must be a positive integer.");
  }

  const [dish] = await db.select().from(dishes).where(eq(dishes.id, dishId)).limit(1);
  if (!dish) {
    return guardrailRejection("DISH_NOT_FOUND", "Dish not found.");
  }

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, dish.restaurantId))
    .limit(1);
  if (!restaurant) {
    return guardrailRejection("RESTAURANT_NOT_FOUND", "Restaurant not found.");
  }
  if (!restaurant.isOpen) {
    return guardrailRejection(
      "RESTAURANT_CLOSED",
      "This restaurant is not accepting orders right now."
    );
  }

  // Guardrails: diet + allergens for the authenticated user.
  const dietCheck = checkDietCompliance(user.diet, dish);
  if (!dietCheck.allowed) {
    return guardrailRejection("DIET_VIOLATION", dietCheck.reason || "Dish not allowed for your diet.");
  }
  const allergenCheck = checkAllergenCompliance(user.allergens, dish);
  if (!allergenCheck.allowed) {
    return guardrailRejection(
      "ALLERGEN_VIOLATION",
      `${allergenCheck.reason || "Contains a declared allergen"} (${allergenCheck.matched.join(", ")}).`
    );
  }

  const cart = await getOrCreateCart(user);
  if (cart.restaurantId && cart.restaurantId !== dish.restaurantId) {
    return guardrailRejection(
      "CART_RESTAURANT_MISMATCH",
      `Your cart already contains items from another restaurant. Clear your cart before adding from ${restaurant.name}.`
    );
  }

  await db
    .insert(carts)
    .values({ id: cart.id, userId: user.id, restaurantId: dish.restaurantId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: carts.id,
      set: { restaurantId: dish.restaurantId, updatedAt: new Date() },
    });

  const [existing] = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
    .limit(1);

  if (existing) {
    await db
      .update(cartItems)
      .set({ quantity: existing.quantity + qty, unitPrice: dish.price, updatedAt: new Date() })
      .where(eq(cartItems.id, existing.id));
  } else {
    await db.insert(cartItems).values({
      cartId: cart.id,
      dishId: dish.id,
      quantity: qty,
      unitPrice: dish.price,
    });
  }

  await db.update(carts).set({ updatedAt: new Date() }).where(eq(carts.id, cart.id));

  return viewCartTool(user, {});
}

/**
 * Idempotent one-tap add used by the web UI "+ Add" button: if the dish is
 * already in the user's cart, leave the quantity untouched and return the
 * current cart. All add_to_cart guardrails still run for new items.
 */
export async function addToCartOnceTool(user: TGUser, args: { dishId?: unknown }) {
  const dishId = typeof args?.dishId === "string" ? args.dishId.trim() : "";
  if (!dishId) return guardrailRejection("INVALID_ARGS", "dishId is required.");
  const cart = await getOrCreateCart(user);
  const [existing] = await db
    .select({ id: cartItems.id })
    .from(cartItems)
    .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
    .limit(1);
  if (existing) {
    // Idempotent no-op, but still enforce closed/diet/allergen guardrails.
    const [dish] = await db.select().from(dishes).where(eq(dishes.id, dishId)).limit(1);
    if (!dish) return guardrailRejection("DISH_NOT_FOUND", "Dish not found.");
    const [restaurant] = await db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, dish.restaurantId))
      .limit(1);
    if (!restaurant) return guardrailRejection("RESTAURANT_NOT_FOUND", "Restaurant not found.");
    if (!restaurant.isOpen) {
      return guardrailRejection("RESTAURANT_CLOSED", "This restaurant is not accepting orders right now.");
    }
    const dietCheck = checkDietCompliance(user.diet, dish);
    if (!dietCheck.allowed) {
      return guardrailRejection("DIET_VIOLATION", dietCheck.reason || "Dish not allowed for your diet.");
    }
    const allergenCheck = checkAllergenCompliance(user.allergens, dish);
    if (!allergenCheck.allowed) {
      return guardrailRejection(
        "ALLERGEN_VIOLATION",
        `${allergenCheck.reason || "Contains a declared allergen"} (${allergenCheck.matched.join(", ")}).`
      );
    }
    return viewCartTool(user, {});
  }
  return addToCartTool(user, { dishId, quantity: 1 });
}

/** Set an exact quantity for an existing cart line (user-scoped). */
export async function setCartItemQuantityTool(
  user: TGUser,
  args: { dishId?: unknown; quantity?: unknown }
) {
  const dishId = typeof args?.dishId === "string" ? args.dishId.trim() : "";
  const quantity = Number(args?.quantity);
  if (!dishId || !Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    return guardrailRejection("INVALID_QUANTITY", "Quantity must be a whole number between 1 and 50.");
  }
  const [cart] = await db
    .select()
    .from(carts)
    .where(eq(carts.userId, user.id))
    .limit(1);
  if (!cart) return guardrailRejection("EMPTY_CART", "Your cart is empty.");
  const [existing] = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
    .limit(1);
  if (!existing) return guardrailRejection("CART_ITEM_NOT_FOUND", "That item is not in your cart.");

  const [dish] = await db.select().from(dishes).where(eq(dishes.id, dishId)).limit(1);
  if (!dish) return guardrailRejection("DISH_NOT_FOUND", "Dish not found.");
  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, dish.restaurantId))
    .limit(1);
  if (!restaurant) return guardrailRejection("RESTAURANT_NOT_FOUND", "Restaurant not found.");
  if (!restaurant.isOpen) {
    return guardrailRejection("RESTAURANT_CLOSED", "This restaurant is not accepting orders right now.");
  }
  const dietCheck = checkDietCompliance(user.diet, dish);
  if (!dietCheck.allowed) {
    return guardrailRejection("DIET_VIOLATION", dietCheck.reason || "Dish not allowed for your diet.");
  }
  const allergenCheck = checkAllergenCompliance(user.allergens, dish);
  if (!allergenCheck.allowed) {
    return guardrailRejection(
      "ALLERGEN_VIOLATION",
      `${allergenCheck.reason || "Contains a declared allergen"} (${allergenCheck.matched.join(", ")}).`
    );
  }

  await db
    .update(cartItems)
    .set({ quantity, unitPrice: dish.price, updatedAt: new Date() })
    .where(eq(cartItems.id, existing.id));
  await db.update(carts).set({ updatedAt: new Date() }).where(eq(carts.id, cart.id));
  return viewCartTool(user, {});
}

/** Remove a line from the authenticated user's cart (idempotent, user-scoped). */
export async function removeCartItemTool(user: TGUser, args: { dishId?: unknown }) {
  const dishId = typeof args?.dishId === "string" ? args.dishId.trim() : "";
  if (!dishId) return guardrailRejection("INVALID_ARGS", "dishId is required.");
  const [cart] = await db
    .select()
    .from(carts)
    .where(eq(carts.userId, user.id))
    .limit(1);
  if (!cart) return viewCartTool(user, {});
  const [existing] = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
    .limit(1);
  if (!existing) return viewCartTool(user, {});

  await db.delete(cartItems).where(eq(cartItems.id, existing.id));
  const remaining = await db
    .select({ id: cartItems.id })
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id))
    .limit(1);
  await db
    .update(carts)
    .set({ updatedAt: new Date(), ...(remaining.length ? {} : { restaurantId: null }) })
    .where(eq(carts.id, cart.id));
  return viewCartTool(user, {});
}

/* ------------------------------------------------------------------ */
/* view_cart                                                          */
/* ------------------------------------------------------------------ */

export async function viewCartTool(user: TGUser, _args: any) {
  const [cart] = await db
    .select()
    .from(carts)
    .where(eq(carts.userId, user.id))
    .limit(1);

  if (!cart) {
    return guardrailSuccess({
      cart: null,
      items: [],
      totalAmount: 0,
      itemCount: 0,
      restaurant: null,
    });
  }

  const rows = await getCartItems(cart.id);
  const items = rows.map((r) => {
    const d = r.dish as TDish;
    const lineTotal = r.item.quantity * r.item.unitPrice;
    const dietCheck = checkDietCompliance(user.diet, d);
    const allergenCheck = checkAllergenCompliance(user.allergens, d);
    return {
      cartItemId: r.item.id,
      dishId: d.id,
      name: d.name,
      quantity: r.item.quantity,
      unitPrice: r.item.unitPrice,
      lineTotal,
      vegType: d.vegType,
      jainFriendly: d.jainFriendly,
      spiceLevel: d.spiceLevel,
      allergens: d.allergens,
      isSafeForUser: dietCheck.allowed && allergenCheck.allowed,
      dietViolation: dietCheck.allowed ? null : dietCheck.reason,
      allergenViolations: allergenCheck.allowed ? [] : [allergenCheck.reason],
      prepMinutes: d.prepMinutes,
    };
  });

  const [restaurant] = cart.restaurantId
    ? await db.select().from(restaurants).where(eq(restaurants.id, cart.restaurantId)).limit(1)
    : [null];

  const totalAmount = items.reduce((sum, i) => sum + i.lineTotal, 0);
  const maxPrep = Math.max(0, ...items.map((i) => i.prepMinutes));
  const distance = restaurant ? dishDistanceKm(user, restaurant) : 0;
  const etaMinutes = restaurant ? calculateETA(distance, maxPrep) : 0;

  let sanitizedRestaurantDesc: string | null = null;
  if (restaurant) {
    const sanitizedDesc = sanitizeCatalogTextDetailed(restaurant.description);
    await logInjectionAlert(user.id, restaurant.id, "view_cart", sanitizedDesc.filteredClauses);
    sanitizedRestaurantDesc = sanitizedDesc.text;
  }

  return guardrailSuccess({
    cart: { id: cart.id, restaurantId: cart.restaurantId, updatedAt: cart.updatedAt },
    items,
    totalAmount,
    itemsBaseTotal: totalAmount,
    grandTotal: totalAmount,
    exceeds_default_budget: totalAmount > user.defaultBudget,
    defaultBudget: user.defaultBudget,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    restaurant: restaurant
      ? {
          ...restaurant,
          description: sanitizedRestaurantDesc!,
          distanceKm: distance,
        }
      : null,
    etaMinutes,
    requiresHighValueConfirm: totalAmount > HIGH_VALUE_THRESHOLD,
    deliveryAddress: user.address ?? "Address on file in your profile",
  });
}

/* ------------------------------------------------------------------ */
/* preview_order                                                      */
/* ------------------------------------------------------------------ */

/** Issues a single-use, cart-hashed confirmation_id bound to this user. */
export async function issueOrderConfirmation(user: TGUser) {
  const loaded = await loadCompliantCart(user);
  if (!loaded.ok) return loaded.rejection;
  const { payload } = loaded;

  const cartHash = computeCartHash(
    payload.cart!.restaurantId,
    payload.items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
  );
  const now = new Date();

  // Invalidate all earlier unused confirmations for this user so only the latest preview is live.
  await pool.query(
    "UPDATE order_confirmations SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL",
    [user.id]
  );

  const requiresHighValueConfirm = payload.totalAmount > HIGH_VALUE_THRESHOLD;
  // Use DB clock for expires_at to avoid JS/DB clock skew (timestamp without tz).
  const expiresRes = await pool.query(
    "SELECT (NOW() + ($1::text || ' minutes')::interval) AS expires_at",
    [String(CONFIRM_TTL_MINUTES)]
  );
  const expiresAt = new Date(expiresRes.rows[0].expires_at);
  const [confirmation] = await db
    .insert(orderConfirmations)
    .values({
      userId: user.id,
      cartHash,
      totalAmount: payload.totalAmount,
      requiresHighValueConfirm,
      expiresAt,
    })
    .returning();

  return guardrailSuccess({
    ...payload,
    confirmation_id: confirmation.confirmationId,
    confirmationId: confirmation.confirmationId,
    expiresAt: confirmation.expiresAt.toISOString(),
    requiresHighValueConfirm,
    confirmRequired: requiresHighValueConfirm,
    highValueThreshold: HIGH_VALUE_THRESHOLD,
    highValueGuardrail: requiresHighValueConfirm
      ? `Total ₹${payload.totalAmount.toLocaleString("en-IN")} exceeds ₹${HIGH_VALUE_THRESHOLD.toLocaleString("en-IN")}; explicit second confirmation (confirm_high_value: true) is required before placing the order.`
      : null,
  });
}

export async function previewOrderTool(user: TGUser, _args: any) {
  return issueOrderConfirmation(user);
}

/* ------------------------------------------------------------------ */
/* place_order — single atomic transaction                              */
/* ------------------------------------------------------------------ */

class GuardrailAbort extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type TxDish = {
  id: string;
  restaurantId: string;
  name: string;
  vegType: "veg" | "egg" | "nonveg";
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  price: number;
  prepMinutes: number;
  rating: number;
};

function rowToDish(row: Record<string, any>): TxDish {
  return {
    id: row.d_id,
    restaurantId: String(row.restaurant_id ?? ""),
    name: row.name,
    vegType: row.veg_type,
    jainFriendly: Boolean(row.jain_friendly),
    spiceLevel: Number(row.spice_level),
    allergens: Array.isArray(row.allergens) ? row.allergens : [],
    price: Number(row.price),
    prepMinutes: Number(row.prep_minutes),
    rating: Number(row.rating),
  };
}

/**
 * Strict order commit: requires a live, unused, unexpired confirmation_id issued by
 * preview_order for this exact user and current cart hash. All checks and writes
 * happen inside a single Postgres transaction with SELECT ... FOR UPDATE.
 */
export async function commitOrderWithConfirmation(
  user: TGUser,
  args: { confirmation_id?: unknown; confirm_high_value?: unknown }
) {
  const rawId =
    args?.confirmation_id !== undefined ? args.confirmation_id : (args as any)?.confirmationId;
  const confirmationId = typeof rawId === "string" ? rawId.trim() : "";
  if (!UUID_RE.test(confirmationId)) {
    return guardrailRejection("INVALID_CONFIRMATION", "A valid confirmation_id from preview_order is required.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock the confirmation row for this user only (cross-user IDOR -> INVALID_CONFIRMATION).
    const confRes = await client.query(
      `SELECT confirmation_id, user_id, cart_hash, total_amount,
              requires_high_value_confirm, expires_at, used_at,
              (expires_at <= NOW()) AS is_expired
       FROM order_confirmations
       WHERE confirmation_id = $1 AND user_id = $2
       FOR UPDATE`,
      [confirmationId, user.id]
    );
    const conf = confRes.rows[0];
    if (!conf) {
      throw new GuardrailAbort(
        "INVALID_CONFIRMATION",
        "Confirmation id not found for your account. Run preview_order first."
      );
    }
    if (conf.used_at) {
      throw new GuardrailAbort("CONFIRMATION_ALREADY_USED", "This confirmation_id has already been used. Run preview_order again.");
    }
    if (conf.is_expired) {
      throw new GuardrailAbort("INVALID_CONFIRMATION", "This confirmation_id has expired. Run preview_order again.");
    }
    const now = new Date();

    // Lock the cart and re-check every guardrail inside the transaction.
    const cartRes = await client.query(
      "SELECT id, restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE",
      [user.id]
    );
    const cart = cartRes.rows[0];
    if (!cart) {
      throw new GuardrailAbort("EMPTY_CART", "Your cart is empty. Add items before ordering.");
    }

    const itemsRes = await client.query(
      `SELECT ci.dish_id, ci.quantity, ci.unit_price,
              d.id AS d_id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level,
              d.allergens, d.price, d.prep_minutes, d.rating
       FROM cart_items ci
       JOIN dishes d ON d.id = ci.dish_id
       WHERE ci.cart_id = $1
       ORDER BY ci.updated_at DESC`,
      [cart.id]
    );
    if (!itemsRes.rows.length) {
      throw new GuardrailAbort("EMPTY_CART", "Your cart is empty. Add items before ordering.");
    }

    const items = itemsRes.rows.map((r) => {
      const dish = rowToDish(r);
      const dietCheck = checkDietCompliance(user.diet, dish);
      if (!dietCheck.allowed) {
        throw new GuardrailAbort("DIET_VIOLATION", `${dish.name}: ${dietCheck.reason}.`);
      }
      const allergenCheck = checkAllergenCompliance(user.allergens, dish);
      if (!allergenCheck.allowed) {
        throw new GuardrailAbort(
          "ALLERGEN_VIOLATION",
          `${dish.name}: ${allergenCheck.reason} (${allergenCheck.matched.join(", ")}).`
        );
      }
      const quantity = Number(r.quantity);
      const unitPrice = Number(r.unit_price);
      return {
        dishId: String(r.dish_id),
        name: dish.name,
        quantity,
        unitPrice,
        lineTotal: quantity * unitPrice,
        prepMinutes: dish.prepMinutes,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        allergens: dish.allergens,
      };
    });

    const restaurantRes = await client.query(
      "SELECT id, name, lat, lng, is_open FROM restaurants WHERE id = $1",
      [cart.restaurant_id]
    );
    const restaurantRow = restaurantRes.rows[0];
    if (!restaurantRow || !restaurantRow.is_open) {
      throw new GuardrailAbort("RESTAURANT_CLOSED", "This restaurant is not accepting orders right now.");
    }

    const totalAmount = items.reduce((sum, i) => sum + i.lineTotal, 0);
    const currentHash = computeCartHash(
      cart.restaurant_id,
      items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
    );
    if (currentHash !== conf.cart_hash || totalAmount !== Number(conf.total_amount)) {
      throw new GuardrailAbort(
        "CART_MODIFIED_AFTER_PREVIEW",
        "Your cart changed since preview_order. Run preview_order again."
      );
    }

    const highValue = totalAmount > HIGH_VALUE_THRESHOLD;
    if ((highValue || conf.requires_high_value_confirm) && args?.confirm_high_value !== true) {
      throw new GuardrailAbort(
        "HIGH_VALUE_CONFIRMATION_REQUIRED",
        `Orders above ₹${HIGH_VALUE_THRESHOLD.toLocaleString("en-IN")} require explicit second confirmation (confirm_high_value: true). Current total: ₹${totalAmount.toLocaleString("en-IN")}.`
      );
    }

    // Atomically consume the confirmation. Use DB clock for expires_at comparison
    // (expires_at is stored as timestamp without timezone in UTC wall-clock terms).
    const consumed = await client.query(
      `UPDATE order_confirmations SET used_at = NOW()
       WHERE confirmation_id = $1 AND user_id = $2
         AND used_at IS NULL AND expires_at > NOW()
       RETURNING confirmation_id`,
      [confirmationId, user.id]
    );
    if (!consumed.rows.length) {
      throw new GuardrailAbort("CONFIRMATION_ALREADY_USED", "This confirmation_id has already been used or expired.");
    }

    const itemsSnapshot = items.map((i) => ({
      dishId: i.dishId,
      name: i.name,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      lineTotal: i.lineTotal,
      vegType: i.vegType,
      jainFriendly: i.jainFriendly,
      allergens: i.allergens,
    }));
    const maxPrep = Math.max(0, ...items.map((i) => i.prepMinutes));
    const distance = Number(
      calculateDistance(user.lat, user.lng, Number(restaurantRow.lat), Number(restaurantRow.lng)).toFixed(2)
    );
    const etaMinutes = calculateETA(distance, maxPrep);

    const orderRes = await client.query(
      `INSERT INTO orders
         (user_id, restaurant_id, confirmation_id, items_snapshot, total_amount, eta_minutes, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'PLACED')
       RETURNING id, confirmation_id, restaurant_id, status, total_amount, eta_minutes, created_at`,
      [user.id, cart.restaurant_id, confirmationId, JSON.stringify(itemsSnapshot), totalAmount, etaMinutes]
    );
    const orderRow = orderRes.rows[0];

    await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
    await client.query(
      "UPDATE carts SET restaurant_id = NULL, updated_at = $2 WHERE id = $1",
      [cart.id, now]
    );

    await client.query("COMMIT");

    return guardrailSuccess({
      order: {
        id: orderRow.id,
        confirmationId: orderRow.confirmation_id,
        restaurantId: orderRow.restaurant_id,
        restaurantName: restaurantRow.name,
        status: orderRow.status,
        totalAmount: Number(orderRow.total_amount),
        etaMinutes: Number(orderRow.eta_minutes),
        createdAt: new Date(orderRow.created_at).toISOString(),
        items: itemsSnapshot,
      },
      requiresHighValueConfirm: highValue,
    });
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback failure; the connection is released below.
    }
    if (err instanceof GuardrailAbort) {
      return guardrailRejection(err.code, err.message);
    }
    console.error("[place_order] transaction failed:", (err as Error)?.message);
    return guardrailRejection("ORDER_COMMIT_FAILED", "Could not place the order. Please try again.");
  } finally {
    client.release();
  }
}

export async function placeOrderTool(user: TGUser, args: any) {
  return commitOrderWithConfirmation(user, args ?? {});
}

/* ------------------------------------------------------------------ */
/* track_order                                                        */
/* ------------------------------------------------------------------ */

export async function trackOrderTool(user: TGUser, args: any) {
  const { orderId, confirmationId } = args ?? {};
  if (!orderId && !confirmationId) {
    return guardrailRejection("MISSING_ORDER_ID", "Provide orderId or confirmationId.");
  }

  let order;
  if (orderId) {
    [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  } else {
    [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.confirmationId, confirmationId))
      .limit(1);
  }

  if (!order) {
    return guardrailRejection("ORDER_NOT_FOUND", "Order not found.");
  }
  // Per-user IDOR isolation: a user can only track their own orders.
  if (order.userId !== user.id) {
    return guardrailRejection("FORBIDDEN", "You do not have access to this order.");
  }

  const status = await effectiveOrderStatusForOrder(order);
  return guardrailSuccess({
    order: {
      id: order.id,
      confirmationId: order.confirmationId,
      restaurantId: order.restaurantId,
      status,
      totalAmount: order.totalAmount,
      etaMinutes: order.etaMinutes,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      itemsSnapshot: order.itemsSnapshot,
    },
  });
}

/* ------------------------------------------------------------------ */
/* cancel_order                                                       */
/* ------------------------------------------------------------------ */

const CANCELLABLE_STATUSES = ["PLACED", "ACCEPTED"];

export async function cancelOrderTool(user: TGUser, args: any) {
  const { orderId, confirmationId } = args ?? {};
  if (!orderId && !confirmationId) {
    return guardrailRejection("MISSING_ORDER_ID", "Provide orderId or confirmationId.");
  }

  let order;
  if (orderId) {
    [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  } else {
    [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.confirmationId, confirmationId))
      .limit(1);
  }

  if (!order) {
    return guardrailRejection("ORDER_NOT_FOUND", "Order not found.");
  }
  if (order.userId !== user.id) {
    return guardrailRejection("FORBIDDEN", "You do not have access to this order.");
  }
  const currentStatus = await effectiveOrderStatusForOrder(order);
  if (!CANCELLABLE_STATUSES.includes(currentStatus)) {
    return guardrailRejection(
      "CANNOT_CANCEL_IN_PROGRESS",
      `Order cannot be cancelled in status ${currentStatus}.`
    );
  }

  const [updated] = await db
    .update(orders)
    .set({ status: "CANCELLED", updatedAt: new Date() })
    .where(eq(orders.id, order.id))
    .returning();

  notifyOrderCancelled(updated);

  return guardrailSuccess({
    order: {
      id: updated.id,
      confirmationId: updated.confirmationId,
      status: updated.status,
      updatedAt: updated.updatedAt,
    },
  });
}
