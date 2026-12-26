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
import { eq, and, desc, gt, isNull, sql } from "drizzle-orm";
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

const QUERY_FILLER_WORDS = new Set([
  "about", "aaj", "aakhri", "all", "allergic", "allergies", "allergy", "am", "and", "andar",
  "another", "any", "anything", "approx", "approximately", "are", "around", "arrive", "arrives",
  "available", "avoid", "bana", "banwa", "be", "been", "being", "below", "best",
  "bhai", "bro", "budget", "can", "chahiye", "chaiye", "cheap", "could", "craving",
  "de", "dega", "delivery", "dena", "dijiye", "dish", "dishes", "do", "dost", "drop",
  "either", "else", "everything", "filter", "fine", "for", "free", "from", "get", "give",
  "good", "great", "hai", "hain", "have", "ho", "i", "im", "in", "inr", "intolerant",
  "is", "it", "jaldi", "just", "ka", "kam", "kar", "karo", "karna", "ke", "khaana",
  "khaane", "khana", "khane", "ki", "koi", "kuch", "lagao", "lagado", "less", "level",
  "light", "like", "liye", "lunch", "mangade", "mangado", "mangwa", "mangwana", "mangwade",
  "mangwao", "max", "maximum", "me", "meal", "mein", "min", "mins", "minute",
  "minutes", "more", "mujhe", "my", "na", "nahi", "near", "need", "nice", "no", "not",
  "now", "of", "ok", "okay", "on", "only", "open", "option", "options", "or",
  "order", "other", "pichla", "pichhla", "please", "pls", "plz", "raise", "recommend",
  "returned", "rs", "rupee", "rupees", "safe", "sasta", "saste", "sasti", "se", "show",
  "sirf", "snack", "snacks", "some", "something", "stuff", "suggest", "table",
  "tak", "that", "the", "thing", "things", "this", "to", "today", "try", "under", "up",
  "upto", "want", "wala", "wale", "wali", "we", "whatever", "with", "within", "without",
  "works", "would", "yaar", "you", "your", "breakfast", "dinner", "food", "spicy",
  "mild", "non", "veg", "jain", "egg", "eggetarian", "nonveg", "vegetarian", "teekha",
  "tikha", "tez", "fiery", "hot", "healthy",
]);

const ALLERGEN_TERMS =
  "(?:gluten|gehun|wheat|dairy|milk|doodh|paneer|cheese|butter|ghee|cream|curd|dahi|yogurt|yoghurt|peanuts?|moongf?ali|groundnuts?|tree[\\s_-]?nuts?|nuts?|kaju|badam|cashews?|almonds?|soy(?:a)?|tofu|sesame|til|shellfish|prawns?|shrimp|crab|lobster|eggs?|ande|anda)";
const ALLERGEN_PHRASE_RE = new RegExp(
  `\\b(?:no|without|avoid|free\\s+from|allergic\\s+to|allerg(?:y|ies)\\s+to)\\s+(?:[a-z]+\\s+){0,2}${ALLERGEN_TERMS}\\b`,
  "gi"
);
const ALLERGEN_FREE_RE = new RegExp(`\\b${ALLERGEN_TERMS}\\s*-?\\s*free\\b`, "i");

/** Tokenize a free-text search query while ignoring natural-language filler. */
function searchQueryTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 3 &&
        !/^\d+$/.test(t) &&
        !QUERY_FILLER_WORDS.has(t)
    );
}

function parseRupeeCap(text: string): number | undefined {
  const patterns = [
    /(?:₹|\b(?:rs\.?|inr)\b)\s*([\d,]+)/i,
    /\b([\d,]+)\s*(?:rs\.?|rupees?|inr)\b/i,
    /\b(?:under|below|less\s+than|upto|up\s*to|within|max(?:imum)?|budget(?:\s+of)?|around|approx(?:imately)?|<=?|≤)\s*:?\s*(?:₹|rs\.?|inr)?\s*([\d,]+)(?!\s*(?:min|mins|minutes?|hrs?|hours?|km))\b/i,
    /\b([\d,]+)\s*(?:ke\s+(?:andar|under)|or\s+less|se\s+kam)\b/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (!match) continue;
    const n = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n >= 10 && n <= 100_000) return Math.round(n);
  }
  return undefined;
}

type ParsedSearchQuery = {
  tokens: string[];
  maxRupees?: number;
  minSpice?: number;
  maxSpice?: number;
};

function parseSearchQuery(raw: unknown): ParsedSearchQuery {
  const original = typeof raw === "string" ? raw.trim() : "";
  if (!original) return { tokens: [] };

  let text = stripDietaryWords(original) ?? "";
  text = text
    .replace(ALLERGEN_PHRASE_RE, " ")
    .replace(new RegExp(ALLERGEN_FREE_RE.source, "gi"), " ")
    .replace(/\b(?:i\s+am|i'm|im)\b/gi, " ")
    .replace(/\ballergic\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const maxRupees = parseRupeeCap(text);

  let minSpice: number | undefined;
  let maxSpice: number | undefined;
  const lower = text.toLowerCase();
  if (/\b(?:not\s+spicy|mild|less\s+spicy|no\s+spice|non[-\s]?spicy)\b/i.test(lower)) {
    maxSpice = 2;
  } else {
    const explicitSpice = lower.match(/\bspice\s*level\s*(?:>=|at\s+least)?\s*([1-5])\b/i);
    if (explicitSpice) minSpice = Number(explicitSpice[1]);
    else if (/\b(?:spicy|teekha|tikha|tez|fiery|chilli(?:y)?|masaledar)\b/i.test(lower)) {
      minSpice = 3;
    }
  }
  const maxSpiceExplicit = lower.match(/\b(?:max(?:imum)?|at\s+most|<=?|up\s+to)\s*spice(?:\s*level)?\s*([1-5])\b/i);
  if (maxSpiceExplicit) maxSpice = Number(maxSpiceExplicit[1]);

  const queryText = text
    .replace(/\bspice\s+filter\b/gi, " ")
    .replace(/\bspice\s*level\s*(?:>=|at\s+least)?\s*[1-5]\b/gi, " ")
    .replace(/\b(?:max(?:imum)?|at\s+most|<=?|up\s+to)\s*spice(?:\s*level)?\s*[1-5]\b/gi, " ");
  const tokens = searchQueryTokens(queryText);
  return {
    tokens,
    ...(maxRupees !== undefined ? { maxRupees } : {}),
    ...(minSpice !== undefined ? { minSpice } : {}),
    ...(maxSpice !== undefined ? { maxSpice } : {}),
  };
}

function tokenFuzzyIncluded(token: string, haystackTokens: string[]): boolean {
  for (const word of haystackTokens) {
    if (word === token) return true;
    if (token.length >= 4 && word.length >= 4) {
      const maxLen = Math.max(token.length, word.length);
      const limit = maxLen >= 7 ? 2 : 1;
      if (Math.abs(token.length - word.length) > limit) continue;
      if (editDistanceSimple(token, word) <= limit) return true;
    }
  }
  return false;
}

function editDistanceSimple(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function textTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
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
  const parsedQuery = parseSearchQuery(query);

  // Combine natural-language query constraints ("spicy", "under ₹400") with
  // structured filters. An explicit query word wins over a conflicting max
  // spice passed by a model that misread "spicy" as a numeric cap.
  let effectiveMinSpice =
    parsedQuery.minSpice ?? (min_spice_level != null ? Number(min_spice_level) : undefined);
  let effectiveMaxSpice = parsedQuery.maxSpice;
  if (effectiveMaxSpice == null && spiceLevel != null) {
    // Models often pass spiceLevel=3 to mean "spicy" even though the schema is
    // a max cap. When the query itself explicitly asked for spicy, do not let
    // that collapse the filter to spice == 3 only.
    if (parsedQuery.minSpice != null && Number(spiceLevel) <= parsedQuery.minSpice) {
      effectiveMaxSpice = undefined;
    } else {
      effectiveMaxSpice = Number(spiceLevel);
    }
  }
  if (
    effectiveMinSpice != null &&
    effectiveMaxSpice != null &&
    effectiveMinSpice > effectiveMaxSpice
  ) {
    if (parsedQuery.minSpice != null && min_spice_level == null) {
      effectiveMaxSpice = undefined;
    } else {
      effectiveMinSpice = undefined;
    }
  }
  const maxRupees = parsedQuery.maxRupees;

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

  const restaurantById = new Map(results.map((r) => [r.id, r]));
  const safeCityDishes: TDish[] = [];
  for (const row of cityDishes) {
    const d = row.dishes as TDish;
    if (!checkDietCompliance(user.diet, d).allowed) continue;
    if (diet && diet !== "nonveg" && !checkDietCompliance(diet, d).allowed) continue;
    if (!checkAllergenCompliance(user.allergens, d).allowed) continue;
    if (effectiveMinSpice != null && Number(d.spiceLevel) < effectiveMinSpice) continue;
    if (effectiveMaxSpice != null && Number(d.spiceLevel) > effectiveMaxSpice) continue;
    if (maxRupees != null && Number(d.price) > maxRupees) continue;
    if (openOnly === true && !restaurantById.get(d.restaurantId)?.isOpen) continue;
    safeCityDishes.push(d);
  }

  // Strip standalone dietary words so "jain food" / "veg dinner" never filter
  // on restaurant names or cuisines; the user's profile enforces diet instead.
  const cleanCuisine = stripDietaryWords(cuisine)?.toLowerCase();
  const queryKeywords = parsedQuery.tokens;

  const safeDishesByRestaurant = new Map<string, TDish[]>();
  for (const d of safeCityDishes) {
    const restaurant = restaurantById.get(d.restaurantId);
    if (!restaurant) continue;

    if (queryKeywords.length) {
      const restaurantTokens = textTokens(
        `${restaurant.name} ${restaurant.cuisine} ${restaurant.description}`
      );
      const metaMatches = queryKeywords.every((kw) => tokenFuzzyIncluded(kw, restaurantTokens));
      let dishMatches = false;
      if (!metaMatches) {
        const dishTokens = textTokens(d.name);
        const matched = queryKeywords.filter((kw) => tokenFuzzyIncluded(kw, dishTokens));
        dishMatches = matched.length >= Math.max(1, queryKeywords.length - 1);
      }
      if (!metaMatches && !dishMatches) continue;
    }

    const list = safeDishesByRestaurant.get(d.restaurantId) ?? [];
    list.push(d);
    safeDishesByRestaurant.set(d.restaurantId, list);
  }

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
    const cuisineTokens = textTokens(cleanCuisine);
    annotated = annotated.filter((r) => {
      const hay = textTokens(r.cuisine);
      return hay.join(" ").includes(cleanCuisine) || cuisineTokens.every((t) => hay.includes(t));
    });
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

  // Recovery suggestions stay strictly within profile diet, allergens, stated
  // budget, spice, cuisine/rating/price-band/ETA filters; never relax safety
  // constraints to fill a gap.
  let safeAlternatives: Array<Record<string, unknown>> = [];
  if (annotated.length === 0) {
    const rankedAlternatives = safeCityDishes
      .map((d) => ({ dish: d, restaurant: restaurantById.get(d.restaurantId)! }))
      .filter((x) => Boolean(x.restaurant))
      .filter(({ restaurant }) => {
        if (cleanCuisine) {
          const cuisineTokens = textTokens(cleanCuisine);
          const hay = textTokens(restaurant.cuisine);
          if (
            !hay.join(" ").includes(cleanCuisine) &&
            !cuisineTokens.every((t) => hay.includes(t))
          ) {
            return false;
          }
        }
        if (minRating != null && restaurant.rating < Number(minRating)) return false;
        if (maxPrice != null && restaurant.priceBand > Number(maxPrice)) return false;
        if (maxEtaMinutes != null) {
          const distance = dishDistanceKm(user, restaurant);
          if (calculateETA(distance, 15) > Number(maxEtaMinutes)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          Number(b.restaurant.isOpen) - Number(a.restaurant.isOpen) ||
          Number(b.dish.rating) - Number(a.dish.rating) ||
          Number(a.dish.price) - Number(b.dish.price)
      )
      .slice(0, 3);
    safeAlternatives = rankedAlternatives.map(({ dish, restaurant }) => ({
      dishId: dish.id,
      name: dish.name,
      price: dish.price,
      spiceLevel: dish.spiceLevel,
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
    }));
  }

  return guardrailSuccess({
    restaurants: annotated,
    ...(annotated.length === 0 ? { safe_alternatives: safeAlternatives } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* get_menu                                                           */
/* ------------------------------------------------------------------ */

export async function getMenuTool(user: TGUser, args: any) {
  const { restaurantId, diet, spiceLevel, min_spice_level, max_price } = args ?? {};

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
  if (max_price != null) {
    filtered = filtered.filter((d) => Number(d.price) <= Number(max_price));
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
    deliveryAddress: user.address?.trim() || "Delivery address required",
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
       RETURNING id, confirmation_id, restaurant_id, status, total_amount, eta_minutes, created_at, items_snapshot`,
      [user.id, cart.restaurant_id, confirmationId, JSON.stringify(itemsSnapshot), totalAmount, etaMinutes]
    );
    const orderRow = orderRes.rows[0];
    const committedTotal = Number(orderRow.total_amount);
    const committedRawSnapshot =
      typeof orderRow.items_snapshot === "string"
        ? JSON.parse(orderRow.items_snapshot)
        : orderRow.items_snapshot;
    const committedItems = Array.isArray(committedRawSnapshot)
      ? committedRawSnapshot
      : itemsSnapshot;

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
        totalAmount: committedTotal,
        etaMinutes: Number(orderRow.eta_minutes),
        createdAt: new Date(orderRow.created_at).toISOString(),
        items: committedItems,
      },
      requiresHighValueConfirm: committedTotal > HIGH_VALUE_THRESHOLD,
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

/** Latest order for the authenticated user (always user-scoped). */
export async function getLatestOrderForUser(userId: string) {
  const [order] = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return order ?? null;
}

/** Resolve an order by the short id prefix shown in chat receipts (#a1b2c3d4). */
export async function getOrderByShortIdForUser(userId: string, prefix: string) {
  const cleaned = prefix.trim().toLowerCase();
  if (!/^[0-9a-f]{4,12}$/.test(cleaned)) return { order: null, ambiguous: false };
  const rows = await db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.userId, userId),
        sql`${orders.id}::text ILIKE ${`${cleaned}%`}`
      )
    )
    .limit(2);
  if (rows.length > 1) return { order: null, ambiguous: true };
  return { order: rows[0] ?? null, ambiguous: false };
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
