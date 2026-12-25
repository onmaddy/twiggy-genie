/**
 * Ephemeral prior-turn menu memory + deterministic dish-name follow-up
 * routing ("sprout chaat special", "masala dosa", "add these three",
 * "order it", "make it two").
 *
 * Memory is guidance only: all dish IDs are re-verified by a fresh get_menu
 * in the follow-up turn and every commerce guardrail still runs unchanged in
 * add_to_cart / preview_order / place_order.
 */

import { sanitizeUntrustedText } from "@/lib/commerce/guardrails";
import { classifyOrderFlowIntent } from "./orderFlow";

export type PriorMenuDish = {
  id: string;
  name: string;
  price: number | null;
  isSafeForUser: boolean;
  violations: string[];
  vegType?: string;
  jainFriendly?: boolean;
  spiceLevel?: number;
  rating?: number;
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
  /** Top safe dishes shown as recommendation cards in the previous turn. */
  recommendedDishNames?: string[];
  assistantText?: string;
};

export type FollowupDishTarget = {
  name: string;
  id: string | null;
  safe: boolean | null;
  /** Explicit per-dish quantity parsed from the message, if any. */
  quantity?: number | null;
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
  /** All dishes selected in one turn (multi-item add / multi-dish inquiry). */
  matchedDishes: FollowupDishTarget[];
  selectionMode: "named" | "top" | "pronoun" | null;
  /** Discovery/recommendation request against the active prior menu. */
  discovery: boolean;
  requestedCategory: "nonveg" | "veg" | "egg" | null;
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

const NUM_TOKEN = "(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|couple|dozen)";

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

/** Remove variant suffixes like "(Combo)" or "(Special)" for base dish matching. */
function stripVariantName(name: unknown): string {
  return cleanLabel(name, 100)
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function editDistance(a: string, b: string): number {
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

/** Typo-tolerant token comparison for dish names (e.g. "parathaa", "paner"). */
function tokensFuzzyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 3) return false;
  const maxLen = Math.max(a.length, b.length);
  const limit = maxLen >= 6 ? 2 : 1;
  if (Math.abs(a.length - b.length) > limit) return false;
  return editDistance(a, b) <= limit;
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

/** Tokens including variant words like "(Special)"/"(Combo)" for exact-name matching. */
function variantTokens(name: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of cleanLabel(name, 100)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)) {
    if (tok.length < 2 || STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/** Variant-preserving normalized key ("butter chicken combo" != "butter chicken special"). */
function dishNameKey(name: string): string {
  return cleanLabel(name, 120)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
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
    const ratingNum = Number(obj.rating);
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
      ...(Number.isFinite(ratingNum) && ratingNum > 0 ? { rating: ratingNum } : {}),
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
  const recommendedDishNames = sanitizeDishList(obj.recommendedDishNames);
  const assistantText =
    typeof obj.assistantText === "string" ? cleanLabel(obj.assistantText, 600) : undefined;
  if (
    !restaurantId &&
    !restaurantName &&
    !dishNames.length &&
    !recommendedDishNames.length &&
    !assistantText
  ) {
    return null;
  }
  return {
    restaurantId,
    restaurantName,
    dishNames,
    ...(recommendedDishNames.length ? { recommendedDishNames } : {}),
    assistantText,
  };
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

/* ------------------------------------------------------------------ */
/* Dish mention extraction (multi-dish + typo tolerant)                */
/* ------------------------------------------------------------------ */

type TextToken = { tok: string; pos: number };

function tokenizeWithPositions(text: string): TextToken[] {
  const out: TextToken[] = [];
  const re = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    out.push({ tok: match[0].toLowerCase(), pos: match.index });
  }
  return out;
}

type DishCandidate = { name: string; tokens: string[]; key: string };

function buildDishCandidates(names: string[]): DishCandidate[] {
  const fullCandidates = new Map<string, DishCandidate>();
  const baseCandidates = new Map<string, DishCandidate>();
  for (const raw of names) {
    const display = cleanLabel(raw, 100);
    if (!display) continue;
    const base = stripVariantName(display) || display;
    const fullTokens = variantTokens(display);
    const baseTokList = baseTokens(base);
    const fullKey = fullTokens.join(" ");
    const baseKey = baseTokList.join(" ");
    if (fullTokens.length && !fullCandidates.has(fullKey)) {
      fullCandidates.set(fullKey, { name: display, tokens: fullTokens, key: fullKey });
    }
    // When the variant suffix adds words ("(Special)", "(Combo)"), also keep
    // a base-name candidate so plain "butter chicken" still matches one dish.
    if (baseTokList.length && baseKey !== fullKey && !baseCandidates.has(baseKey)) {
      baseCandidates.set(baseKey, { name: base, tokens: baseTokList, key: baseKey });
    }
  }
  return [...fullCandidates.values(), ...baseCandidates.values()];
}

type DishMatch = {
  name: string;
  start: number;
  end: number;
  tokenStart: number;
  tokenEnd: number;
  tokenCount: number;
  score: number;
};

type TextDishMatch = DishMatch & { matchedTokens: string[] };

function findCandidateMatch(
  tokens: string[],
  textTokens: TextToken[]
): { tokenStart: number; tokenEnd: number; score: number } | null {
  const len = tokens.length;
  if (!len || !textTokens.length) return null;
  for (let start = 0; start < textTokens.length; start++) {
    let searchFrom = start;
    let last = -1;
    let matched = 0;
    let score = 0;
    for (let k = 0; k < len; k++) {
      let found = -1;
      // First token must match at `start`; later tokens may skip up to two
      // intervening words (e.g. "jeera and rice") with a small gap penalty.
      const maxGap = k === 0 ? 0 : 2;
      const windowEnd = Math.min(textTokens.length, searchFrom + maxGap + 1);
      for (let j = searchFrom; j < windowEnd; j++) {
        if (tokensFuzzyEqual(tokens[k], textTokens[j].tok)) {
          found = j;
          break;
        }
      }
      if (found < 0) break;
      matched++;
      const dist = editDistance(tokens[k], textTokens[found].tok);
      score += dist === 0 ? 10 : Math.max(3, 10 - dist * 3);
      if (k > 0 && found > last + 1) score -= 2 * (found - last - 1);
      last = found;
      searchFrom = found + 1;
    }
    if (matched === len) {
      return { tokenStart: start, tokenEnd: last, score: score + len * 5 };
    }
  }
  return null;
}

function findDishMentions(names: string[], rawText: string): TextDishMatch[] {
  const text = typeof rawText === "string" ? rawText.slice(0, 4000) : "";
  if (!text.trim()) return [];
  const textTokens = tokenizeWithPositions(text);
  if (!textTokens.length) return [];
  const candidates = buildDishCandidates(names);
  const found: TextDishMatch[] = [];
  for (const candidate of candidates) {
    const m = findCandidateMatch(candidate.tokens, textTokens);
    if (!m) continue;
    const startTok = textTokens[m.tokenStart];
    const endTok = textTokens[m.tokenEnd];
    found.push({
      name: candidate.name,
      start: startTok.pos,
      end: endTok.pos + endTok.tok.length,
      tokenStart: m.tokenStart,
      tokenEnd: m.tokenEnd,
      tokenCount: candidate.tokens.length,
      score: m.score,
      matchedTokens: candidate.tokens,
    });
  }
  if (!found.length) return [];
  found.sort(
    (a, b) =>
      a.start - b.start ||
      b.tokenCount - a.tokenCount ||
      b.score - a.score ||
      a.name.localeCompare(b.name)
  );
  const selected: TextDishMatch[] = [];
  const seenKeys = new Set<string>();
  for (const match of found) {
    const key = dishNameKey(match.name);
    if (!key || seenKeys.has(key)) continue;
    if (
      selected.some(
        (s) => !(match.end <= s.start || match.start >= s.end)
      )
    ) {
      continue;
    }
    seenKeys.add(key);
    selected.push(match);
    if (selected.length >= 12) break;
  }
  return selected.sort((a, b) => a.start - b.start);
}

/** Ordered unique dish names mentioned in text (typo-tolerant against names). */
export function extractDishNamesFromText(names: string[], text: string): string[] {
  return findDishMentions(names, text).map((m) => m.name);
}

/** Detect the dietary category requested by the latest user text. */
export function detectRequestedCategory(text: string): "nonveg" | "veg" | "egg" | null {
  const t = String(text ?? "").toLowerCase();
  if (!t.trim()) return null;
  if (
    /\bnon[\s-]?veg(?:etarian)?\b|\bnonveg\b|\b(?:chicken|mutton|meat|beef|pork|fish|prawn|prawns|crab|lobster|seafood|keema|gosht)\b/i.test(
      t
    )
  ) {
    return "nonveg";
  }
  if (/\b(?:egg(?:s)?|anda|ande|eggetarian)\b/i.test(t)) return "egg";
  if (/\b(?:veg(?:etarian)?|jain|shakahari)\b/i.test(t)) return "veg";
  return null;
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
  if (dTok.length >= 2 && dTok.every((t) => uTok.some((u) => tokensFuzzyEqual(t, u)))) return 85;
  if (uTok.length >= 2 && uTok.every((t) => dTok.some((d) => tokensFuzzyEqual(d, t)))) return 80;
  if (dTok.length === 1 && dTok[0].length >= 4 && uTok.some((u) => tokensFuzzyEqual(dTok[0], u))) {
    return 65;
  }
  return 0;
}

function dishNamesForContext(ctx: PriorMenuContext): string[] {
  if (ctx.dishes.length) return ctx.dishes.map((d) => d.name);
  return ctx.dishNames;
}

/** Rank duplicate menu entries: safe variants first, then higher rating / spice. */
export function sortMenuDishChoices(dishes: PriorMenuDish[]): PriorMenuDish[] {
  return dishes.slice().sort((a, b) => {
    if (a.isSafeForUser !== b.isSafeForUser) return a.isSafeForUser ? -1 : 1;
    const ratingDiff = Number(b.rating ?? 0) - Number(a.rating ?? 0);
    if (ratingDiff !== 0) return ratingDiff;
    const spiceDiff = Number(b.spiceLevel ?? 0) - Number(a.spiceLevel ?? 0);
    if (spiceDiff !== 0) return spiceDiff;
    const priceDiff = Number(a.price ?? Number.MAX_SAFE_INTEGER) - Number(b.price ?? Number.MAX_SAFE_INTEGER);
    if (priceDiff !== 0) return priceDiff;
    return a.id.localeCompare(b.id);
  });
}

function findDishObject(ctx: PriorMenuContext, name: string | null): PriorMenuDish | null {
  if (!name || !ctx.dishes.length) return null;
  const targetNorm = normalizeDishName(name);
  if (!targetNorm) return null;
  const targetExact = dishNameKey(name);
  const exactVariant = targetExact
    ? ctx.dishes.filter((d) => dishNameKey(d.name) === targetExact)
    : [];
  if (exactVariant.length) return sortMenuDishChoices(exactVariant)[0];
  const exact = ctx.dishes.filter((d) => normalizeDishName(d.name) === targetNorm);
  if (exact.length) return sortMenuDishChoices(exact)[0];
  let best: { dish: PriorMenuDish; score: number } | null = null;
  for (const dish of ctx.dishes) {
    const score = dishMatchScore(dish.name, name);
    if (score <= 0) continue;
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        (best.dish.isSafeForUser !== dish.isSafeForUser
          ? dish.isSafeForUser
          : Number(dish.rating ?? 0) > Number(best.dish.rating ?? 0)))
    ) {
      best = { dish, score };
    }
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
  if (!norm) return false;
  return ctx.dishNames.some((n) => {
    const dn = normalizeDishName(n);
    return dn && (dn === norm || dn.includes(norm) || norm.includes(dn));
  });
}

const ASKS_OTHER_RESTAURANT_RE =
  /\b(?:another|other|different|new|some\s+other)\s+(?:restaurant|place|spot|joint|eatery|outlet|cafe|shop)\b|\b(?:change|switch|move)\s+(?:to\s+)?(?:a\s+)?(?:another|other|different)?\s*(?:restaurant|place)\b|\bsearch\s+(?:for\s+)?(?:restaurants?|places?)\b|\bnearby\s+(?:restaurants?|places?)\b|\bsomewhere\s+else\b|\belsewhere\b|\bnot\s+(?:this|that)\s+(?:restaurant|place)\b/i;

const DISCOVERY_OTHER_RE =
  /\b(?:restaurants?|places?|spots?|joints?|outlets?|cafes?|cuisines?)\b/i;

const DISCOVERY_RE =
  /\b(?:suggest|recommend(?:ations?)?|give\s+me\s+(?:some\s+)?(?:ideas?|options?|picks?)|what\s+(?:should|can|do)\s+i\s+(?:eat|order|have)|what(?:'s| is)\s+good|best\s+(?:dishes?|picks?|options?)|top\s+(?:dishes?|picks?|options?)|(?:some|any)\s+(?:good|nice|crazy|spicy|bold|teekha|non[-\s]?veg|veg|egg|light|safe)\s+(?:dishes?|options?|picks?|food)|crazy\s+(?:dishes?|food|options?|non[-\s]?veg)|kya\s+kha(?:u|un)|kuch\s+(?:suggest|batao|acha|teekha|crazy))\b/i;

const STRONG_ADD_RE =
  /\b(?:add|order|bring|make\s+(?:it|that|this)|i'?ll\s+take|i'?ll\s+have|can\s+i\s+get|could\s+i\s+get|can\s+you\s+add|could\s+you\s+add)\b/i;

const PRONOUN_ORDER_RE =
  /\b(?:add|order|get|take|want|i'?ll\s+take|let'?s\s+(?:add|order|get))\b[^.!?]{0,50}(?:\b(?:it|that|this|one|same|again)\b|\bthe\s+dish\b)/i;

const CONFIRM_ACTION_RE =
  /\b(?:add|order|get|take|make\s+it)\s+(?:it|that|this|one|same|the\s+same|two|three|four|five|\d+)\b/i;

const INQUIRY_RE =
  /\b(?:price|cost|how\s+much|is\s+(?:it|this|that|the)|does\s+(?:it|this|that)|do\s+you|have\s+you|what\s+is|what'?s|which|safe|allerg(?:y|en|ens|ic)|contains?|ingredients?|jain|vegan|veg(?:etarian)?|spicy|spice|rating|recommend|suggest|show|tell\s+me|compare|vs\.?|options?|available|open|calories?)\b/i;

const FACT_INQUIRY_RE =
  /\b(?:how\s+much|price|cost|allerg\w*|contains?|ingredients?|jain|vegan|calories?|rating|compare|vs\.?|safe)\b/i;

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
 * Implicit selection phrases like "add this three in cart", "add all these",
 * "add both", "order these 2 items". Returns count=null for "all/these".
 */
function parseImplicitSelection(
  text: string
): { matched: boolean; count: number | null } {
  const t = text.trim();
  if (!t) return { matched: false, count: null };
  const withNum = new RegExp(
    `\\b(?:this|these|those|them|all|both)\\s+(${NUM_TOKEN})\\b(?:\\s+(?:dishes?|items?|picks?|options?))?`,
    "i"
  );
  const m = t.match(withNum);
  if (m) {
    const count = parseQtyToken(m[1]);
    if (count != null) return { matched: true, count };
  }
  if (/\b(?:them\s+all|all\s+of\s+them|all\s+these|all\s+those)\b/i.test(t)) {
    return { matched: true, count: null };
  }
  if (/\bboth(?:\s+of\s+them)?\b/i.test(t)) {
    return { matched: true, count: 2 };
  }
  const verbNum = new RegExp(
    `\\b(?:add|order|get|take|put|bring)\\s+(${NUM_TOKEN})\\s+(?:of\\s+(?:these|those|them)|(?:dishes?|items?|picks?|options?)|(?:in|to)\\s+(?:the\\s+|my\\s+)?cart)\\b`,
    "i"
  );
  const vm = t.match(verbNum);
  if (vm) {
    const count = parseQtyToken(vm[1]);
    if (count != null) return { matched: true, count };
  }
  if (/\b(?:this|these|those|them)\s+(?:dishes?|items?|picks?|options?)\b/i.test(t)) {
    return { matched: true, count: null };
  }
  if (/\b(?:add|order|get)\s+all\b|\badd\s+(?:them|it)\s+all\b/i.test(t)) {
    return { matched: true, count: null };
  }
  return { matched: false, count: null };
}

/** Parse an explicit per-dish quantity immediately preceding a mention. */
function parseQuantityBeforeMention(text: string, mentionStart: number): number | null {
  const before = text.slice(Math.max(0, mentionStart - 20), mentionStart);
  const m = before.match(
    new RegExp(`(?:^|[\\s,])(?:x|×)?\\s*(${NUM_TOKEN}|\\d{1,2})\\s*(?:x|×)?\\s*$`, "i")
  );
  if (!m) return null;
  const n = parseQtyToken(m[1]);
  return n != null && n <= 20 ? n : null;
}

/** Rank context dishes for discovery/implicit fallback picks. */
export function rankMenuDishesForRequest(
  dishes: PriorMenuDish[],
  latestUserText = ""
): PriorMenuDish[] {
  const category = detectRequestedCategory(latestUserText);
  const safe = dishes.filter((d) => d.isSafeForUser);
  return safe.sort((a, b) => {
    if (category) {
      const aMatch = a.vegType === category ? 0 : 1;
      const bMatch = b.vegType === category ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }
    const ratingDiff = Number(b.rating ?? 0) - Number(a.rating ?? 0);
    if (ratingDiff !== 0) return ratingDiff;
    const spiceDiff = Number(b.spiceLevel ?? 0) - Number(a.spiceLevel ?? 0);
    if (spiceDiff !== 0) return spiceDiff;
    const priceDiff =
      Number(a.price ?? Number.MAX_SAFE_INTEGER) - Number(b.price ?? Number.MAX_SAFE_INTEGER);
    if (priceDiff !== 0) return priceDiff;
    return a.id.localeCompare(b.id);
  });
}

function dedupeNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const key = dishNameKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

const UNKNOWN_NAME_IGNORE = new Set([
  ...STOPWORDS,
  "cart", "basket", "now", "right", "too", "also", "both", "all", "of", "a",
  "an", "the", "some", "any", "one", "two", "three", "four", "five", "six",
  "seven", "eight", "nine", "ten", "couple", "dozen", "more", "extra",
  "please", "kindly", "quickly", "fast",
]);

/**
 * Extract dish-like segments the user explicitly named that did NOT match any
 * menu dish (e.g. "add jeera rice and butter chicken" when the active menu has
 * no butter chicken). Those names are returned as unverified targets so the
 * route can refuse them deterministically after a fresh get_menu instead of
 * silently substituting a previously recommended dish.
 */
function extractUnknownDishNames(
  rawText: string,
  mentions: TextDishMatch[]
): Array<{ name: string; start: number }> {
  const text = typeof rawText === "string" ? rawText.slice(0, 600) : "";
  if (!text.trim()) return [];
  const segments: Array<{ start: number; end: number; value: string }> = [];
  const sepRe = /\s*(?:,|&|\+|;|\band\b)\s*/gi;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = sepRe.exec(text)) !== null) {
    segments.push({ start: cursor, end: m.index, value: text.slice(cursor, m.index) });
    cursor = m.index + m[0].length;
  }
  segments.push({ start: cursor, end: text.length, value: text.slice(cursor) });

  const out: Array<{ name: string; start: number }> = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    if (segment.end <= segment.start) continue;
    const overlapsMention = mentions.some(
      (x) => !(x.end <= segment.start || x.start >= segment.end)
    );
    if (overlapsMention) continue;
    const kept: string[] = [];
    for (const tok of tokenizeWithPositions(segment.value)) {
      if (tok.tok.length < 2) continue;
      if (/^\d+$/.test(tok.tok)) continue;
      if (UNKNOWN_NAME_IGNORE.has(tok.tok)) continue;
      kept.push(tok.tok);
      if (kept.length >= 5) break;
    }
    if (!kept.length) continue;
    const key = kept.join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: key, start: segment.start });
  }
  return out;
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
  const targetUserId = String(userId ?? "").trim();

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
  } else if (memory && (!targetUserId || memoryEntry)) {
    ctx = memory;
  }
  if (!ctx) return null;

  const latest = latestUserText.trim();
  if (!latest) return null;
  if (ASKS_OTHER_RESTAURANT_RE.test(latest)) return null;
  // Cart-level preview/checkout/place-order commands are never dish-name
  // add follow-ups (e.g. "place my order" must not re-add a dish).
  if (classifyOrderFlowIntent(latest, prevAssistantMsg)) return null;
  // Defense-in-depth: never route explicit cart/order checkout wording into
  // the dish follow-up planner even if it is negated or oddly phrased.
  if (
    /\b(?:(?:place|submit|finalize|complete|confirm|preview|review|check\s*out|checkout)\b[^.!?]{0,30}\b(?:order|cart|basket)|(?:order|cart|basket)\b[^.!?]{0,30}\b(?:place|submit|preview|confirm|check\s*out|checkout))\b/i.test(
      latest
    )
  ) {
    return null;
  }

  const plain = latest.replace(/\s+/g, " ");
  const words = plain.split(/\s+/).filter(Boolean).length;
  const shortEnough = plain.length <= 160 && words <= 24;
  const isBareConfirm = PURE_BARE_CONFIRM_RE.test(plain);

  // A bare "yes"/"confirm" after an order preview must go through place_order flow.
  if (isBareConfirm && PREVIEW_CUE_RE.test(prevAssistantMsg)) return null;

  const dishNames = dishNamesForContext(ctx);
  const category = detectRequestedCategory(plain);
  const emptyTargetFields = {
    matchedDishName: null,
    matchedDishId: null,
    matchedDishSafe: null,
    quantity: null,
    quantityMode: null,
  } as const;

  const userMentionMatches = findDishMentions(dishNames, plain);
  const userMentions = userMentionMatches.map((m) => m.name);
  const assistantMentions = prevAssistantMsg
    ? findDishMentions(dishNames, prevAssistantMsg).map((m) => m.name)
    : [];
  const recommendedNames: string[] = [];
  for (const rawRec of hint?.recommendedDishNames ?? []) {
    const cleanedRec = cleanLabel(rawRec, 120);
    if (!cleanedRec) continue;
    // Preserve variant names ("Butter Chicken (Combo)") so implicit selections
    // ("add this three in cart") map to the exact recommendation-card dishes.
    const match = extractDishNamesFromText(dishNames, cleanedRec);
    recommendedNames.push(match[0] ?? cleanedRec);
  }

  const qtyInfo = parseQuantityFollowup(plain);
  const strongAdd = STRONG_ADD_RE.test(plain);
  const pronounOrder = PRONOUN_ORDER_RE.test(plain);
  const confirmAction = CONFIRM_ACTION_RE.test(plain);
  const implicit = parseImplicitSelection(plain);
  const inquiryCue = INQUIRY_RE.test(plain) || /\?/.test(plain);
  const asksFact =
    FACT_INQUIRY_RE.test(plain) &&
    (/\?/.test(plain) || /\b(?:is|are|does|do|what|which|how|tell|compare)\b/i.test(plain));
  const discoveryCue = DISCOVERY_RE.test(plain);
  const unknownNamedTargets =
    strongAdd && !implicit.matched && !pronounOrder && !asksFact
      ? extractUnknownDishNames(plain, userMentionMatches)
      : [];
  const unknownOnly =
    !userMentions.length && !implicit.matched && !pronounOrder && unknownNamedTargets.length > 0;

  // Discovery/recommendation request against the active prior menu.
  if (
    !userMentions.length &&
    !implicit.matched &&
    !pronounOrder &&
    discoveryCue &&
    !DISCOVERY_OTHER_RE.test(plain)
  ) {
    return {
      context: ctx,
      ...emptyTargetFields,
      wantsAdd: false,
      isInquiry: true,
      asksOtherRestaurant: false,
      matchedDishes: [],
      selectionMode: "top",
      discovery: true,
      requestedCategory: category,
    };
  }

  const hasAddIntent =
    strongAdd || pronounOrder || confirmAction || Boolean(qtyInfo) || implicit.matched;
  if (!userMentions.length && !(shortEnough && hasAddIntent)) return null;
  // A message that only names unverified dishes still needs to reach the route
  // for a fresh-menu refusal (unless the text is just filler like "make it
  // two" with no named dish content at all).
  if (unknownOnly && !shortEnough) return null;

  const explicitAddCommand = hasAddIntent && !(asksFact && !implicit.matched && !pronounOrder);
  const isInquiry = !explicitAddCommand && inquiryCue && !userMentions.length
    ? true
    : !explicitAddCommand && inquiryCue;
  const wantsAdd = !isInquiry && (explicitAddCommand || userMentions.length > 0);

  let selectionMode: "named" | "top" | "pronoun" | null = null;
  let targetNames: string[] = [];
  const perTargetQty = new Map<string, number | null>();

  if (userMentions.length || unknownNamedTargets.length) {
    selectionMode = "named";
    // Interleave verified mentions and unverified named segments in text order.
    if (unknownNamedTargets.length) {
      const ordered = [
        ...userMentionMatches.map((x) => ({ name: x.name, start: x.start })),
        ...unknownNamedTargets,
      ].sort((a, b) => a.start - b.start);
      targetNames = dedupeNames(ordered.map((x) => x.name));
    } else {
      targetNames = dedupeNames(userMentions);
    }
    if (implicit.matched && implicit.count != null && targetNames.length > implicit.count) {
      targetNames = targetNames.slice(0, implicit.count);
    }
    // Per-mention quantity prefix ("2 Jeera Rice and Aloo Paratha").
    for (const matched of userMentionMatches) {
      const key = dishNameKey(matched.name);
      if (perTargetQty.has(key)) continue;
      perTargetQty.set(key, parseQuantityBeforeMention(plain, matched.start));
    }
    if (!userMentions.length && unknownNamedTargets.length) {
      // Do not let an explicit add of only unknown dishes fall into the
      // previous-recommendation fallback.
      targetNames = dedupeNames(unknownNamedTargets.map((x) => x.name));
    }
  } else if (hasAddIntent) {
    if (!implicit.matched && !pronounOrder && !assistantMentions.length && !recommendedNames.length) {
      return null;
    }
    // Implicit plural picks ("add this three in cart") follow the verified
    // recommendation cards; singular pronouns ("order it") prefer the dish
    // explicitly referenced in the assistant's last reply.
    const candidates = implicit.matched
      ? dedupeNames([...recommendedNames, ...assistantMentions])
      : dedupeNames([...assistantMentions, ...recommendedNames]);
    const usedFallback = !candidates.length;
    if (usedFallback) {
      // A bare pronoun ("order it", "add that") with no referenced dish is
      // handled by the route against the current cart; only explicit implicit
      // selections ("add this three in cart", "add all these") may fall back
      // to the top-ranked safe dishes from the menu.
      if (!implicit.matched) return null;
      selectionMode = "top";
      const ranked = rankMenuDishesForRequest(ctx.dishes, plain).map((d) => d.name);
      if (ranked.length) {
        targetNames = ranked;
      } else {
        targetNames = dedupeNames(ctx.dishNames);
      }
    } else {
      selectionMode = "pronoun";
      targetNames = candidates;
    }
    if (implicit.matched && implicit.count != null) {
      targetNames = targetNames.slice(0, implicit.count);
    } else if (implicit.matched && implicit.count == null) {
      // "add all/these": use the shown picks, capped; if no shown picks,
      // fall back to at most three top safe dishes rather than the whole menu.
      const cap = usedFallback ? 3 : 5;
      targetNames = targetNames.slice(0, cap);
    } else {
      // Bare pronoun ("order it", "add that") selects the primary reference.
      targetNames = targetNames.slice(0, 1);
    }
  }

  if (!targetNames.length) return null;

  const targets: FollowupDishTarget[] = targetNames.map((name) => {
    const dish = findDishObject(ctx, name);
    const key = dishNameKey(name);
    const perQty = perTargetQty.get(key);
    return {
      name,
      id: dish?.id ?? null,
      safe: dish ? dish.isSafeForUser : null,
      ...(perQty != null ? { quantity: perQty } : {}),
    };
  });

  const singleTarget = targets.length === 1;
  const perDishQtyInfo = implicit.matched ? null : qtyInfo;
  const primary = targets[0];
  const primaryDish = findDishObject(ctx, primary.name);

  return {
    context: ctx,
    matchedDishName: primary?.name ?? null,
    matchedDishId: primaryDish?.id ?? null,
    matchedDishSafe: primaryDish ? primaryDish.isSafeForUser : null,
    quantity:
      singleTarget && primary.quantity != null
        ? primary.quantity
        : singleTarget && perDishQtyInfo
        ? perDishQtyInfo.quantity
        : null,
    quantityMode: singleTarget && perDishQtyInfo ? perDishQtyInfo.mode : null,
    wantsAdd,
    isInquiry,
    asksOtherRestaurant: false,
    matchedDishes: targets,
    selectionMode,
    discovery: false,
    requestedCategory: category,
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
