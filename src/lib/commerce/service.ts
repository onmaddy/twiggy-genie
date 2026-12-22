import { createHash } from "crypto";
import { db } from "@/db";
import {
  users,
  restaurants,
  dishes,
  carts,
  cartItems,
  orderConfirmations,
  orders,
} from "@/db/schema";
import { eq, and, desc, gt, isNull } from "drizzle-orm";
import {
  checkDietCompliance,
  checkAllergenCompliance,
  sanitizeCatalogText,
} from "./guardrails";
import { calculateDistance, calculateETA } from "./search";
import { verifyToken } from "@/lib/auth";
import { notifyOrderCancelled } from "@/lib/orders/events";

export const HIGH_VALUE_THRESHOLD = 2000; // ₹2,000 double-confirm threshold
export const CONFIRM_TTL_MINUTES = 30;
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

/* ------------------------------------------------------------------ */
/* search_restaurants                                                 */
/* ------------------------------------------------------------------ */

export async function searchRestaurantsTool(user: TGUser, args: any) {
  const { query, cuisine, maxPrice, minRating, maxEtaMinutes, diet: _diet, spiceLevel: _spiceLevel, city, openOnly } = args ?? {};
  const searchCity = (city || user.city).trim();

  // Build filters with proper drizzle operators
  let filters: any = eq(restaurants.city, searchCity);
  if (openOnly === true) filters = and(filters, eq(restaurants.isOpen, true));

  const results = await db.select().from(restaurants).where(filters);

  let annotated = results.map((r) => {
    const distance = dishDistanceKm(user, r);
    const eta = calculateETA(distance, 15);
    return {
      ...r,
      description: sanitizeCatalogText(r.description),
      distanceKm: distance,
      etaMinutes: eta,
    };
  });

  // Client-side filters (diet/spice are dish-level; restaurant-level filters applied here).
  if (cuisine) {
    annotated = annotated.filter((r) =>
      r.cuisine.toLowerCase().includes((cuisine as string).toLowerCase())
    );
  }
  if (query) {
    const q = (query as string).toLowerCase();
    annotated = annotated.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.cuisine.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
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
  const { restaurantId, diet, spiceLevel } = args ?? {};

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
  if (diet && diet !== "nonveg") {
    filtered = filtered.filter((d) => {
      const check = checkDietCompliance(diet, d);
      return check.allowed;
    });
  }

  return guardrailSuccess({
    restaurant: {
      ...restaurant,
      description: sanitizeCatalogText(restaurant.description),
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
    return guardrailRejection("ALLERGEN_VIOLATION", allergenCheck.reason || "Dish contains an allergen you are allergic to.");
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
      isSafeForUser:
        checkDietCompliance(user.diet, d).allowed &&
        checkAllergenCompliance(user.allergens, d).allowed,
      dietViolation: checkDietCompliance(user.diet, d).allowed ? null : checkDietCompliance(user.diet, d).reason,
      allergenViolations: checkAllergenCompliance(user.allergens, d).allowed
        ? []
        : [checkAllergenCompliance(user.allergens, d).reason],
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

  return guardrailSuccess({
    cart: { id: cart.id, restaurantId: cart.restaurantId, updatedAt: cart.updatedAt },
    items,
    totalAmount,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    restaurant: restaurant
      ? {
          ...restaurant,
          description: sanitizeCatalogText(restaurant.description),
          distanceKm: distance,
        }
      : null,
    etaMinutes,
    requiresHighValueConfirm: totalAmount > HIGH_VALUE_THRESHOLD,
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
  await db
    .update(orderConfirmations)
    .set({ usedAt: now })
    .where(
      and(
        eq(orderConfirmations.userId, user.id),
        isNull(orderConfirmations.usedAt)
      )
    );

  const requiresHighValueConfirm = payload.totalAmount > HIGH_VALUE_THRESHOLD;
  const expiresAt = new Date(now.getTime() + CONFIRM_TTL_MINUTES * 60 * 1000);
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
/* place_order                                                        */
/* ------------------------------------------------------------------ */

/**
 * Strict order commit: requires a live, unused, unexpired confirmation_id issued by
 * preview_order for this exact user and current cart hash. Never auto-mints one.
 */
export async function commitOrderWithConfirmation(
  user: TGUser,
  args: { confirmation_id?: unknown; confirm_high_value?: unknown }
) {
  const rawId =
    args?.confirmation_id !== undefined ? args.confirmation_id : (args as any)?.confirmationId;
  const confirmationId = typeof rawId === "string" ? rawId.trim() : "";
  if (!confirmationId) {
    return guardrailRejection("MISSING_CONFIRMATION_ID", "A confirmation_id from preview_order is required.");
  }
  if (!UUID_RE.test(confirmationId)) {
    return guardrailRejection("INVALID_CONFIRMATION_ID", "A valid confirmation_id from preview_order is required.");
  }

  // Scoped by user.id so another user's confirmation is indistinguishable from forged.
  const [confirmation] = await db
    .select()
    .from(orderConfirmations)
    .where(and(eq(orderConfirmations.confirmationId, confirmationId), eq(orderConfirmations.userId, user.id)))
    .limit(1);
  if (!confirmation) {
    return guardrailRejection("INVALID_CONFIRMATION_ID", "Confirmation id not found for your account. Run preview_order first.");
  }
  if (confirmation.usedAt) {
    return guardrailRejection("CONFIRMATION_USED", "This confirmation_id has already been used. Run preview_order again.");
  }
  const now = new Date();
  if (confirmation.expiresAt <= now) {
    return guardrailRejection("CONFIRMATION_EXPIRED", "This confirmation_id has expired. Run preview_order again.");
  }

  const loaded = await loadCompliantCart(user);
  if (!loaded.ok) return loaded.rejection;
  const { payload, restaurant } = loaded;

  const currentHash = computeCartHash(
    payload.cart!.restaurantId,
    payload.items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
  );
  if (currentHash !== confirmation.cartHash || payload.totalAmount !== confirmation.totalAmount) {
    return guardrailRejection("CART_HASH_MISMATCH", "Your cart changed since preview_order. Run preview_order again.");
  }

  const highValue = payload.totalAmount > HIGH_VALUE_THRESHOLD;
  if ((highValue || confirmation.requiresHighValueConfirm) && args?.confirm_high_value !== true) {
    return guardrailRejection(
      "HIGH_VALUE_CONFIRMATION_REQUIRED",
      `Orders above ₹${HIGH_VALUE_THRESHOLD.toLocaleString("en-IN")} require explicit second confirmation (confirm_high_value: true). Current total: ₹${payload.totalAmount.toLocaleString("en-IN")}.`
    );
  }

  // Atomic single-use consumption prevents replay under concurrent calls.
  const [consumed] = await db
    .update(orderConfirmations)
    .set({ usedAt: now })
    .where(
      and(
        eq(orderConfirmations.confirmationId, confirmationId),
        eq(orderConfirmations.userId, user.id),
        isNull(orderConfirmations.usedAt),
        gt(orderConfirmations.expiresAt, now)
      )
    )
    .returning();
  if (!consumed) {
    return guardrailRejection("CONFIRMATION_USED", "This confirmation_id has already been used.");
  }

  const itemsSnapshot = payload.items.map((i) => ({
    dishId: i.dishId,
    name: i.name,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    lineTotal: i.lineTotal,
  }));
  const maxPrep = Math.max(0, ...payload.items.map((i) => i.prepMinutes));
  const distance = dishDistanceKm(user, restaurant);
  const etaMinutes = calculateETA(distance, maxPrep);

  const [order] = await db
    .insert(orders)
    .values({
      userId: user.id,
      restaurantId: restaurant.id,
      confirmationId,
      itemsSnapshot,
      totalAmount: payload.totalAmount,
      etaMinutes,
      status: "PLACED",
    })
    .returning();

  // Clear the cart after placing the order.
  await db.delete(cartItems).where(eq(cartItems.cartId, payload.cart!.id));
  await db.update(carts).set({ restaurantId: null, updatedAt: new Date() }).where(eq(carts.id, payload.cart!.id));

  return guardrailSuccess({
    order: {
      id: order.id,
      confirmationId: order.confirmationId,
      restaurantId: order.restaurantId,
      status: order.status,
      totalAmount: order.totalAmount,
      etaMinutes: order.etaMinutes,
      createdAt: order.createdAt.toISOString(),
      items: itemsSnapshot,
    },
    requiresHighValueConfirm: highValue,
  });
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

  return guardrailSuccess({
    order: {
      id: order.id,
      confirmationId: order.confirmationId,
      restaurantId: order.restaurantId,
      status: order.status,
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
  if (!CANCELLABLE_STATUSES.includes(order.status)) {
    return guardrailRejection(
      "ORDER_NOT_CANCELLABLE",
      `Order cannot be cancelled in status ${order.status}.`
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
