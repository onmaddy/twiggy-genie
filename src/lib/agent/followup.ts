/**
 * Ephemeral prior-turn menu memory + deterministic dish-name follow-up
 * routing ("sprout chaat special", "masala dosa", "yes add that",
 * "make it two").
 *
 * Memory is guidance only: all dish IDs are re-verified by a fresh get_menu
 * in the follow-up turn and every commerce guardrail still runs unchanged in
 * add_to_cart / preview_order / place_order.
 */

import { sanitizeUntrustedText } from "@/lib/commerce/guardrails";

export type PriorMenuDish = {
  id: string;
  name: string;
  price: number | null;
  isSafeForUser: boolean;
  violations: string[];
  vegType?: string;
  jainFriendly?: boolean;
  spiceLevel?: number;
};

export type PriorMenuContext = {
  restaurantId: string;
  restaurantName?: string;
  dishes: PriorMenuDish[];
  dishNames: string[];
  fetchedAt: number;
};

export type PriorTurnHint = {
  restaurantId?: string;
  restaurantName?: string;
  dishNames?: string[];
  assistantText?: string;
};

export type FollowupPlan = {
  context: PriorMenuContext;
  matchedDishName: string | null;
  matchedDishId: string | null;
  matchedDishSafe: boolean | null;
  quantity: number | null;
  quantityMode: "set" | "add" | null;
  wantsAdd: boolean;
  isInquiry: boolean;
  asksOtherRestaurant: boolean;
};

const RESTAURANT_ID_RE = /^R\d{3}$/;
const DISH_ID_RE = /^D\d{4}$/;
const MAX_DISHES = 40;
const MEMORY_TTL_MS = 20 * 60 * 1000;
const MAX_MEMORY_USERS = 500;

const STOPWORDS = new Set([
  "about", "after", "again", "also", "and", "any", "are", "can", "could", "for",
  "from", "have", "here", "just", "like", "make", "more", "not", "one", "only",
  "order", "please", "same", "show", "some", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "two", "want", "what",
  "when", "where", "which", "will", "with", "would", "your", "you", "menu",
  "dish", "dishes", "price", "rupees", "under", "veg", "nonveg", "spicy",
  "add", "get", "take", "yes", "yeah", "ok", "okay", "sure", "how", "much",
  "does", "did", "is", "it", "its", "of", "or", "to", "in", "on", "my", "me",
]);

const DISH_GENERIC_WORDS = new Set([
  "special", "large", "medium", "small", "regular", "combo", "plate", "bowl",
  "half", "full", "single", "double", "classic", "premium", "deluxe", "fresh",
  "new", "jumbo", "mini", "family", "pack",
]);

const NUM_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, couple: 2, dozen: 12,
};

type MemoryEntry = { at: number; ctx: PriorMenuContext };
const menuMemory = new Map<string, MemoryEntry>();

function cleanLabel(value: unknown, maxChars = 80): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/<\/?untrusted_catalog_text>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
  if (!cleaned) return "";
  return sanitizeUntrustedText(cleaned).slice(0, maxChars).trim();
}

function normalizeDishName(name: unknown): string {
  return cleanLabel(name, 120)
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function baseTokens(name: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of normalizeDishName(name).split(/\s+/)) {
    if (tok.length < 3 || STOPWORDS.has(tok) || DISH_GENERIC_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

export function sanitizeDishList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw.slice(0, MAX_DISHES * 2)) {
    const name = cleanLabel(item, 80);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_DISHES) break;
  }
  return out;
}

function collectViolations(raw: Record<string, any>): string[] {
  const out: string[] = [];
  const push = (value: unknown) => {
    const text = cleanLabel(value, 160);
    if (text && !out.includes(text)) out.push(text);
  };
  if (Array.isArray(raw.violations)) raw.violations.forEach(push);
  else if (typeof raw.violations === "string") push(raw.violations);
  if (typeof raw.dietViolation === "string") push(raw.dietViolation);
  if (Array.isArray(raw.allergenViolations)) raw.allergenViolations.forEach(push);
  else if (typeof raw.allergenViolations === "string") push(raw.allergenViolations);
  if (typeof raw.reason === "string") push(raw.reason);
  return out;
}

function sanitizeMenuDishes(raw: unknown): PriorMenuDish[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PriorMenuDish[] = [];
  for (const item of raw.slice(0, MAX_DISHES * 3)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, any>;
    const id = cleanLabel(obj.id, 12).trim();
    if (!DISH_ID_RE.test(id) || seen.has(id)) continue;
    const name = cleanLabel(obj.name, 100);
    if (!name) continue;
    const violations = collectViolations(obj);
    const isSafeForUser =
      typeof obj.isSafeForUser === "boolean"
        ? obj.isSafeForUser
        : typeof obj.is_safe_for_user === "boolean"
        ? obj.is_safe_for_user
        : violations.length === 0;
    if (!isSafeForUser && violations.length === 0) {
      violations.push("Not safe for your diet or allergens");
    }
    const priceNum = Number(obj.price);
    const price = Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum) : null;
    const spiceNum = Number(obj.spiceLevel ?? obj.spice_level);
    const vegRaw = obj.vegType ?? obj.veg_type;
    const vegType = typeof vegRaw === "string" ? cleanLabel(vegRaw, 20) : undefined;
    const jain =
      typeof obj.jainFriendly === "boolean"
        ? obj.jainFriendly
        : typeof obj.jain_friendly === "boolean"
        ? obj.jain_friendly
        : undefined;
    seen.add(id);
    out.push({
      id,
      name,
      price,
      isSafeForUser,
      violations,
      ...(vegType ? { vegType } : {}),
      ...(jain !== undefined ? { jainFriendly: jain } : {}),
      ...(Number.isFinite(spiceNum) && spiceNum > 0 ? { spiceLevel: spiceNum } : {}),
    });
    if (out.length >= MAX_DISHES) break;
  }
  return out;
}

export function sanitizePriorTurnHint(raw: unknown): PriorTurnHint | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.restaurantId === "string" ? obj.restaurantId.trim() : "";
  const restaurantId = RESTAURANT_ID_RE.test(id) ? id : undefined;
  const restaurantName = cleanLabel(obj.restaurantName) || undefined;
  const dishNames = sanitizeDishList(obj.dishNames);
  const assistantText =
    typeof obj.assistantText === "string" ? cleanLabel(obj.assistantText, 600) : undefined;
  if (!restaurantId && !restaurantName && !dishNames.length && !assistantText) return null;
  return { restaurantId, restaurantName, dishNames, assistantText };
}

function pruneMemory(now: number) {
  for (const [key, entry] of menuMemory) {
    if (now - entry.at > MEMORY_TTL_MS) menuMemory.delete(key);
  }
  while (menuMemory.size > MAX_MEMORY_USERS) {
    const oldest = menuMemory.keys().next().value as string | undefined;
    if (!oldest) break;
    menuMemory.delete(oldest);
  }
}

/** Remember the latest successful get_menu snapshot for this authenticated user/session. */
export function rememberMenuContext(userId: string, ctx: PriorMenuContext) {
  const restaurantId = cleanLabel(ctx.restaurantId, 16).trim();
  if (!userId || !RESTAURANT_ID_RE.test(restaurantId)) return;
  const now = Date.now();
  pruneMemory(now);
  const dishes = sanitizeMenuDishes(ctx.dishes);
  const dishNames = sanitizeDishList([...dishes.map((d) => d.name), ...(ctx.dishNames ?? [])]);
  const restaurantName = cleanLabel(ctx.restaurantName) || undefined;
  menuMemory.delete(userId);
  menuMemory.set(userId, {
    at: now,
    ctx: {
      restaurantId,
      ...(restaurantName ? { restaurantName } : {}),
      dishes,
      dishNames,
      fetchedAt: now,
    },
  });
}

/** Extract sanitized menu metadata from either raw get_menu JSON or compact output. */
export function extractMenuContext(
  restaurantId: unknown,
  result: unknown
): PriorMenuContext | null {
  let parsed: any = result;
  if (typeof result === "string") {
    try {
      parsed = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const restaurant = parsed.restaurant;
  const id = cleanLabel(restaurant?.id ?? restaurantId, 16);
  if (!RESTAURANT_ID_RE.test(id)) return null;

  const rawList: unknown[] = [];
  if (Array.isArray(parsed.dishes)) rawList.push(...parsed.dishes);
  else if (Array.isArray(parsed.safe_dishes)) rawList.push(...parsed.safe_dishes);
  if (Array.isArray(parsed.unsafe_named_dishes)) {
    for (const item of parsed.unsafe_named_dishes) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      rawList.push({
        ...obj,
        isSafeForUser: false,
        violations: [obj.reason ?? obj.violations],
      });
    }
  }
  const dishes = sanitizeMenuDishes(rawList);
  const dishNames = sanitizeDishList(
    dishes.length ? dishes.map((d) => d.name) : parsed.dish_names ?? parsed.dishNames
  );
  const restaurantName = cleanLabel(restaurant?.name) || undefined;
  return {
    restaurantId: id,
    ...(restaurantName ? { restaurantName } : {}),
    dishes,
    dishNames,
    fetchedAt: Date.now(),
  };
}

function dishMatchScore(dishName: string, text: string): number {
  const dn = normalizeDishName(dishName);
  const un = normalizeDishName(text);
  if (!dn || !un) return 0;
  if (dn === un) return 100;
  if (dn.length >= 4 && new RegExp(`(?:^|\\s)${escapeRegExp(dn)}(?:\\s|$)`).test(un)) return 95;
  if (dn.length >= 4 && un.includes(dn)) return 90;
  const dTok = baseTokens(dishName);
  const uTok = baseTokens(text);
  if (!dTok.length || !uTok.length) return 0;
  if (dTok.length >= 2 && dTok.every((t) => uTok.includes(t))) return 85;
  if (uTok.length >= 2 && uTok.every((t) => dTok.includes(t))) return 80;
  if (dTok.length === 1 && dTok[0].length >= 4 && uTok.includes(dTok[0])) return 65;
  return 0;
}

function findDishNameInText(
  names: string[],
  text: string,
  preferLast = false
): { name: string; score: number } | null {
  if (!text.trim()) return null;
  const normText = normalizeDishName(text);
  let best: { name: string; score: number; index: number } | null = null;
  for (const name of names) {
    const score = dishMatchScore(name, text);
    if (score <= 0) continue;
    const dn = normalizeDishName(name);
    let index = normText.lastIndexOf(dn);
    if (index < 0) {
      for (const tok of baseTokens(name)) {
        const i = normText.lastIndexOf(tok);
        if (i > index) index = i;
      }
    }
    if (
      !best ||
      score > best.score ||
      (score === best.score && (preferLast ? index > best.index : index < best.index))
    ) {
      best = { name, score, index };
    }
  }
  return best ? { name: best.name, score: best.score } : null;
}

function countFullDishMentions(names: string[], text: string): number {
  const un = normalizeDishName(text);
  if (!un) return 0;
  const seen = new Set<string>();
  for (const name of names) {
    const dn = normalizeDishName(name);
    if (dn.length < 4) continue;
    if (un.includes(dn) || dishMatchScore(name, text) >= 90) seen.add(dn);
  }
  return seen.size;
}

function dishNamesForContext(ctx: PriorMenuContext): string[] {
  if (ctx.dishes.length) return ctx.dishes.map((d) => d.name);
  return ctx.dishNames;
}

function findDishObject(ctx: PriorMenuContext, name: string | null): PriorMenuDish | null {
  if (!name || !ctx.dishes.length) return null;
  const targetNorm = normalizeDishName(name);
  const exact = ctx.dishes.find((d) => normalizeDishName(d.name) === targetNorm);
  if (exact) return exact;
  let best: { dish: PriorMenuDish; score: number } | null = null;
  for (const dish of ctx.dishes) {
    const score = dishMatchScore(dish.name, name);
    if (score > 0 && (!best || score > best.score)) best = { dish, score };
  }
  return best?.dish ?? null;
}

/** Public helper used by the route to match a target dish against a fresh menu. */
export function findDishInMenu(ctx: PriorMenuContext, name: string | null): PriorMenuDish | null {
  return findDishObject(ctx, name);
}

export function contextHasDishName(ctx: PriorMenuContext, name: string | null): boolean {
  if (!name) return false;
  if (findDishObject(ctx, name)) return true;
  const norm = normalizeDishName(name);
  return ctx.dishNames.some((n) => {
    const dn = normalizeDishName(n);
    return dn && norm && (dn === norm || dn.includes(norm) || norm.includes(dn));
  });
}

const ASKS_OTHER_RESTAURANT_RE =
  /\b(?:another|other|different|new|some\s+other)\s+(?:restaurant|place|spot|joint|eatery|outlet|cafe|shop)\b|\b(?:change|switch|move)\s+(?:to\s+)?(?:a\s+)?(?:another|other|different)?\s*(?:restaurant|place)\b|\bsearch\s+(?:for\s+)?(?:restaurants?|places?)\b|\bnearby\s+(?:restaurants?|places?)\b|\bsomewhere\s+else\b|\belsewhere\b|\bnot\s+(?:this|that)\s+(?:restaurant|place)\b/i;

const STRONG_ADD_RE =
  /\b(?:add|order|bring|make\s+(?:it|that|this)|i'?ll\s+take|i'?ll\s+have|can\s+i\s+get|could\s+i\s+get|can\s+you\s+add|could\s+you\s+add)\b/i;

const PRONOUN_ORDER_RE =
  /\b(?:add|order|get|take|want|i'?ll\s+take|let'?s\s+(?:add|order|get))\b[^.!?]{0,50}\b(?:it|that|this|one|same|again|dish)\b/i;

const CONFIRM_ACTION_RE =
  /\b(?:add|order|get|take|make\s+it)\s+(?:it|that|this|one|same|the\s+same|two|three|four|five|\d+)\b/i;

const INQUIRY_RE =
  /\b(?:price|cost|how\s+much|is\s+(?:it|this|that|the)|does\s+(?:it|this|that)|do\s+you|have\s+you|what\s+is|what'?s|which|safe|allerg(?:y|en|ens|ic)|contains?|ingredients?|jain|vegan|veg(?:etarian)?|spicy|spice|rating|recommend|suggest|show|tell\s+me|compare|vs\.?|options?|available|open|calories?)\b/i;

const PURE_BARE_CONFIRM_RE =
  /^(?:yes+|yep|yeah|sure|ok(?:ay)?|fine|works|that works|sounds good|confirm(?:ed)?|go ahead|proceed|place it|place the order|do it|haan|ha|theek hai|thik hai|chalo|kar do)[.! ]*$/i;

const PREVIEW_CUE_RE =
  /\b(?:preview|confirmation_id|shall i proceed|shall i place|ready to place|place (?:the |your )?order|confirm(?:ation)?|order total|grand total|itemized)\b/i;

const QTY_TOKEN = "(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|couple|dozen)";

function parseQtyToken(token: string | undefined): number | null {
  if (!token) return null;
  const key = token.toLowerCase();
  const n = /^\d+$/.test(key) ? Number(key) : NUM_WORDS[key];
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(50, Math.trunc(n));
}

function parseQuantityFollowup(text: string): { quantity: number; mode: "set" | "add" } | null {
  const t = text.trim();
  if (!t) return null;
  const setPatterns = [
    new RegExp(`\\b(?:make|set|change|update)\\s+(?:it|that|this|the\\s+quantity|quantity|qty)\\s*(?:to|=|:)?\\s*(${QTY_TOKEN})\\b`, "i"),
    new RegExp(`\\b(?:quantity|qty)\\s*(?:to|=|:)?\\s*(${QTY_TOKEN})\\b`, "i"),
    new RegExp(`\\bfor\\s+(${QTY_TOKEN})(?:\\s+(?:people|persons?|plates?|portions?|servings?))?\\b`, "i"),
  ];
  for (const pattern of setPatterns) {
    const m = t.match(pattern);
    const n = parseQtyToken(m?.[1]);
    if (n != null) return { quantity: n, mode: "set" };
  }
  if (/\b(?:one\s+more|another)\b/i.test(t)) return { quantity: 1, mode: "add" };
  const addPatterns = [
    new RegExp(`\\b(?:add|order|get|take|bring|want|need|i'?ll\\s+take|i'?ll\\s+have)\\s+(${QTY_TOKEN})\\b`, "i"),
    new RegExp(`\\b(${QTY_TOKEN})\\s+(?:more|extra)\\b`, "i"),
    new RegExp(`\\b(?:x|×)\\s*(${QTY_TOKEN})\\b|\\b(${QTY_TOKEN})\\s*(?:x|×)\\b`, "i"),
    new RegExp(`^\\s*(${QTY_TOKEN})\\s+(?=\\p{L})`, "iu"),
    new RegExp(`\\b(${QTY_TOKEN})\\s+(?:plates?|portions?|servings?|pieces?|pcs|bowls?|cups?)\\b`, "i"),
  ];
  for (const pattern of addPatterns) {
    const m = t.match(pattern);
    const n = parseQtyToken(m?.[1] ?? m?.[2]);
    if (n != null) return { quantity: n, mode: "add" };
  }
  return null;
}

/**
 * Resolve the latest get_menu context for a follow-up turn and classify it.
 * Returns null for unrelated new searches, explicit other-restaurant requests,
 * and bare preview confirmations (handled by the normal order flow).
 */
export function resolveFollowupPlan(
  userId: string,
  latestUserText: string,
  prevAssistantMsg: string,
  rawHint?: unknown
): FollowupPlan | null {
  const now = Date.now();
  pruneMemory(now);
  const memoryEntry = menuMemory.get(userId);
  const memory =
    memoryEntry && now - memoryEntry.at <= MEMORY_TTL_MS ? memoryEntry.ctx : null;
  const hint = sanitizePriorTurnHint(rawHint);

  let ctx: PriorMenuContext | null = null;
  if (hint?.restaurantId) {
    if (memory && memory.restaurantId === hint.restaurantId) {
      ctx = {
        ...memory,
        dishNames: sanitizeDishList([
          ...memory.dishNames,
          ...(hint.dishNames ?? []),
        ]),
        ...(memory.restaurantName || hint.restaurantName
          ? { restaurantName: memory.restaurantName ?? hint.restaurantName }
          : {}),
      };
    } else {
      ctx = {
        restaurantId: hint.restaurantId,
        ...(hint.restaurantName ? { restaurantName: hint.restaurantName } : {}),
        dishes: [],
        dishNames: sanitizeDishList(hint.dishNames ?? []),
        fetchedAt: now,
      };
    }
  } else if (memory) {
    ctx = memory;
  }
  if (!ctx) return null;

  const latest = latestUserText.trim();
  if (!latest) return null;
  if (ASKS_OTHER_RESTAURANT_RE.test(latest)) return null;

  const plain = latest.replace(/\s+/g, " ");
  const words = plain.split(/\s+/).filter(Boolean).length;
  const shortEnough = plain.length <= 110 && words <= 14;
  const isBareConfirm = PURE_BARE_CONFIRM_RE.test(plain);

  // A bare "yes"/"confirm" after an order preview must go through place_order flow.
  if (isBareConfirm && PREVIEW_CUE_RE.test(prevAssistantMsg)) return null;

  const dishNames = dishNamesForContext(ctx);
  const fullMentions = countFullDishMentions(dishNames, plain);
  const dishFromUser = fullMentions >= 1 ? findDishNameInText(dishNames, plain) : null;
  const dishFromAssistant =
    !dishFromUser && prevAssistantMsg
      ? findDishNameInText(dishNames, prevAssistantMsg, true)
      : null;

  const qtyInfo = parseQuantityFollowup(plain);
  const strongAdd = STRONG_ADD_RE.test(plain);
  const pronounOrder = PRONOUN_ORDER_RE.test(plain);
  const confirmAction = CONFIRM_ACTION_RE.test(plain);
  const inquiryCue = INQUIRY_RE.test(plain) || /\?/.test(plain);
  const multipleDishes = fullMentions >= 2;
  const isInquiry = multipleDishes || (inquiryCue && !strongAdd && !qtyInfo);

  const actionCue = strongAdd || pronounOrder || confirmAction || Boolean(qtyInfo);
  if (!dishFromUser && !(shortEnough && actionCue)) return null;

  const targetName = dishFromUser?.name ?? (actionCue ? dishFromAssistant?.name ?? null : null);
  const targetDish = findDishObject(ctx, targetName);

  let wantsAdd = false;
  if (!isInquiry) {
    if (dishFromUser) wantsAdd = true;
    else if (actionCue) wantsAdd = true;
  }

  return {
    context: ctx,
    matchedDishName: targetName ?? null,
    matchedDishId: targetDish?.id ?? null,
    matchedDishSafe: targetDish ? targetDish.isSafeForUser : null,
    quantity: qtyInfo?.quantity ?? null,
    quantityMode: qtyInfo?.mode ?? null,
    wantsAdd,
    isInquiry,
    asksOtherRestaurant: false,
  };
}

/** Trusted system-prompt addendum for a grounded dish follow-up. */
export function priorMenuPromptBlock(ctx: PriorMenuContext, plan?: FollowupPlan | null): string {
  const name = ctx.restaurantName ? `${ctx.restaurantName} ` : "";
  const dishList = ctx.dishes.length
    ? ctx.dishes
    : ctx.dishNames.map((dishName) => ({
        name: dishName,
        price: null as number | null,
        isSafeForUser: true,
        violations: [] as string[],
      }));
  const summary = dishList
    .slice(0, 12)
    .map((d) => {
      const price = d.price != null ? ` (₹${d.price.toLocaleString("en-IN")})` : "";
      const unsafe =
        d.isSafeForUser === false
          ? ` [UNSAFE: ${d.violations.join("; ") || "not safe for profile"}]`
          : "";
      return `${d.name}${price}${unsafe}`;
    })
    .join("; ");
  const matched = plan?.matchedDishName
    ? `\nMatched dish from this menu: ${plan.matchedDishName}${
        plan.matchedDishSafe === false ? " (UNSAFE for the user's profile)" : ""
      }.`
    : "";
  return `[PRIOR_TURN_MENU_CONTEXT]
The user's latest message follows up on the menu from ${name}(restaurantId: ${ctx.restaurantId}) shown in your immediately previous turn.${matched}
Cached dishes from that get_menu result (these dishes existed on the menu; NEVER say a listed dish is "not on the menu"): ${summary || "call get_menu to verify"}.
Rules:
- Call get_menu with restaurantId "${ctx.restaurantId}" FIRST. Do NOT call search_restaurants or switch to another restaurant; the active menu is locked unless the user explicitly asked for another restaurant/place.
- Use the exact dishId from this turn's get_menu result for any add_to_cart or quantity change.
- If the matched dish is unsafe for diet/allergens, state the exact guardrail reason, keep the cart unchanged, and offer only safe dishes from this menu.`;
}
