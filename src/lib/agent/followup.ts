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
  /** True for "something else" / "different dish" / "other options" requests. */
  alternative?: boolean;
  /** Dishes already shown/added that alternative discovery should skip. */
  excludeDishNames?: string[];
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
type ShownEntry = { at: number; restaurantId: string; names: string[] };
/** Dish names already presented to the user for the active restaurant. */
const shownDishesMemory = new Map<string, ShownEntry>();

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

/**
 * Normalized base-dish slug with variant suffixes removed and punctuation
 * folded to single spaces ("Butter Chicken (Combo)" -> "butter chicken").
 * Used to diversify discovery picks and exclude every variant of a dish that
 * was already shown/added.
 */
export function baseDishSlug(name: unknown): string {
  return stripVariantName(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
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
  for (const [key, entry] of shownDishesMemory) {
    if (now - entry.at > MEMORY_TTL_MS) shownDishesMemory.delete(key);
  }
  while (shownDishesMemory.size > MAX_MEMORY_USERS) {
    const oldest = shownDishesMemory.keys().next().value as string | undefined;
    if (!oldest) break;
    shownDishesMemory.delete(oldest);
  }
}

/** Accumulate dish names already shown for the active restaurant (for "something else"). */
export function rememberDiscoveryDishes(
  userId: string,
  restaurantId: unknown,
  names: string[]
): void {
  const uid = String(userId ?? "").trim();
  const rid = cleanLabel(restaurantId, 16).trim();
  if (!uid || !RESTAURANT_ID_RE.test(rid)) return;
  const now = Date.now();
  pruneMemory(now);
  const existing = shownDishesMemory.get(uid);
  const prior =
    existing && existing.restaurantId === rid ? existing.names : [];
  const cleaned = sanitizeDishList(
    names.filter((n): n is string => typeof n === "string")
  );
  const merged = dedupeNames([...prior, ...cleaned]).slice(-MAX_DISHES);
  shownDishesMemory.delete(uid);
  shownDishesMemory.set(uid, { at: now, restaurantId: rid, names: merged });
}

/** Previously shown dish names for this user/restaurant, if still fresh. */
export function getRememberedDiscoveryDishes(
  userId: string,
  restaurantId: unknown
): string[] {
  const uid = String(userId ?? "").trim();
  const rid = cleanLabel(restaurantId, 16).trim();
  const entry = shownDishesMemory.get(uid);
  if (!entry) return [];
  if (Date.now() - entry.at > MEMORY_TTL_MS) {
    shownDishesMemory.delete(uid);
    return [];
  }
  return entry.restaurantId === rid ? [...entry.names] : [];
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
  /\b(?:suggest|recommend(?:ations?)?|show(?:\s+me)?(?:\s+some)?\s+(?:options?|choices?|dish(?:es)?|picks?|what\s+you\s+have)|give\s+me\s+(?:some\s+)?(?:ideas?|options?|picks?|choices?|dish(?:es)?)|list\s+(?:options?|choices?|dish(?:es)?)|what\s+(?:should|can|do|could)\s+i\s+(?:eat|order|have|get|try)|what(?:'s| is)\s+(?:good|available|safe|nice|on\s+the\s+menu)|what\s+do\s+you\s+(?:have|suggest|recommend)|what\s+are\s+(?:my|the)\s+options|best\s+(?:dish(?:es)?|picks?|options?)|top\s+(?:dish(?:es)?|picks?|options?)|(?:some|any)\s+(?:good|nice|crazy|spicy|bold|teekha|non[-\s]?veg|veg|egg|light|safe)\s+(?:dish(?:es)?|options?|picks?|food)|crazy\s+(?:dish(?:es)?|food|options?|non[-\s]?veg)|browse|explore|kya\s+kha(?:u|un)|kuch\s+(?:suggest|batao|acha|accha|teekha|crazy|dikhao)|mangwa\s+(?:de|do|dena)|options?\s+(?:dikhao|batao))\b/i;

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
  /^(?:yes+|yep|yeah|yup|sure|ok(?:ay)?|fine|works|that works|sounds good|confirm(?:ed)?|go ahead|proceed|place it|place the order|do it|haan|ha|theek hai|thik hai|chalo|kar do)(?:\s+(?:please|pls|plz|thanks))?[.! ]*$/i;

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

/* ------------------------------------------------------------------ */
/* Discovery vs explicit dish selection classification                 */
/* ------------------------------------------------------------------ */

const ALTERNATIVE_DISH_RE = new RegExp(
  [
    "\\b(?:something|anything)\\s+(?:else|different|new|more)\\b",
    "\\b(?:different|another|other|alternative|alternate|new)\\s+(?:dish|dishes|option|options|item|items|pick|picks|choice|choices|food|thing|things|one|ones)\\b",
    "\\b(?:other|more|different|alternative|alternate)\\s+(?:options?|choices?|dishes?|picks?|items?|ones?)\\b",
    "\\b(?:show|give|suggest|recommend|find|list|see|display)\\s+(?:me\\s+)?(?:a\\s+|an\\s+|some\\s+)?(?:more|other|something\\s+else|anything\\s+else|different|another|new)\\b",
    "\\bwhat\\s+else\\b",
    "\\bnot\\s+(?:this|that)\\s+(?:one|dish)\\b",
    "\\b(?:kuch\\s+(?:aur|alag|different|naya)|koi\\s+(?:aur|alag|doosra|dusra)|(?:doosra|doosri|dusra|dusri|alag)\\s+(?:dish|option|kuch)|aur\\s+(?:options?|dishes?|kuch)|(?:kuch\\s+)?(?:aur|alag)\\s+(?:dikhao|batao|suggest\\s+karo))\\b",
  ].join("|"),
  "i"
);

const EXPLORE_BROWSE_RE = new RegExp(
  [
    "\\b(?:show|show\\s+me|give\\s+me|give|list|display|see|browse|explore|view|suggest|recommend|find|search|look\\s+for|tell\\s+me)\\b[^.!?]{0,40}\\b(?:options?|choices?|dish(?:es)?|food|menu|restaurants?|places?|ideas?|picks?|suggestions?|recommendations?|something|anything|what(?:'s|\\s+is)?\\s+(?:good|available|safe|nice))\\b",
    "\\b(?:show\\s+me|show|give\\s+me|give)\\s+(?:the\\s+)?(?:options?|choices?|dish(?:es)?|menu|specials?|what\\s+you\\s+have|available\\s+options?)\\b",
    "\\b(?:want|need|looking\\s+for)\\b[^.!?]{0,30}\\b(?:options?|choices?|suggestions?|ideas?|recommendations?|dish(?:es)?)\\b",
    "\\b(?:what|which)\\s+(?:can|should|do|could|would)\\s+i\\s+(?:eat|order|have|get|try)\\b",
    "\\bwhat(?:'s|\\s+is)\\s+(?:good|available|safe|nice|tasty|there|on\\s+(?:the\\s+)?menu)\\b",
    "\\bwhat\\s+do\\s+you\\s+(?:have|suggest|recommend)\\b",
    "\\bwhat\\s+are\\s+(?:my|the)\\s+options\\b",
    "\\b(?:any|some)\\s+(?:options?|choices?|suggestions?|recommendations?|ideas?)\\b",
    "\\b(?:something|anything)\\s+(?:nice|good|light|spicy|healthy|different|else|new|safe|veg|nonveg|non-veg|tast(?:y|ier)|filling|hearty|cheaper|cheap|affordable|healthier|healthful|quick|fast|lighter|mild|jain|egg|fresh|hot|protein[\\s-]?rich|more|better)\\b",
    "\\b(?:whatever|anything)\\s+(?:they|you|is|looks|seems)\\b",
    "\\bsurprise\\s+me\\b|\\bchef'?s\\s+choice\\b",
    "\\b(?:i'?m|i\\s+am)\\s+(?:hungry|starving)\\b",
    "\\b(?:kya\\s+kha(?:u|un|na|ye)|kuch\\s+(?:batao|suggest|acha|accha|dikhao|teekha|crazy|alag|aur)|options?\\s+(?:dikhao|batao|show)|mangwa\\s+(?:de|do|dena)|kuch\\s+mangwa|mujhe\\s+kuch\\s+(?:acha|accha|khana|khilao))\\b",
    "\\b(?:browse|explore)\\s+(?:the\\s+)?(?:menu|options?|dish(?:es)?)\\b",
    "\\b(?:show|open|view|see)\\s+(?:the\\s+)?menu\\b",
  ].join("|"),
  "i"
);

const FILTER_CONSTRAINT_RE =
  /₹\s*\d|\b(?:under|below|less\s+than|within|max(?:imum)?|up\s+to|budget|around)\b[^.!?\n]{0,12}\d|\b\d+\s*(?:rupees?|rs\.?|inr)\b|\b(?:spicy|teekha|mild|veg(?:etarian)?|vegan|jain|non[\s-]?veg|egg(?:etarian)?|high\s+protein|light|healthy|dinner|lunch|breakfast|snack|dessert|meal|cuisine|allerg\w*|gluten|dairy|soy|peanut|nut|shellfish|sesame)\b/i;

const STRONG_ACTION_VERB_RE =
  /\b(?:add|put|include|order|select|choose|pick|take|get|bring|grab|mangwa(?:o|d|de|do|dena)?|mangao|mangwao|daal(?:o|do|de|dena)?|dal(?:o|do|de|dena)?|le\s+lo|lelo)\b/i;
const SOFT_WANT_RE = /\b(?:want|would\s+like|need|chahiye|chaiye)\b/i;
const TARGET_PRONOUN_RE =
  /\b(?:add|put|include|order|select|choose|pick|take|get|bring|grab|mangwa\w*|mangao|mangwao|daal\w*|dal\w*)\s+(?:me\s+|us\s+)?(?:the\s+)?(?:it|that|this|these|those|them|one|same|both|all|wala|wali|wale|yeh|ye|isko|ise|inhe|unhe|wahi)\b|\bi'?ll\s+(?:take|have|order|get)\s+(?:the\s+)?(?:it|that|this|these|those|them|one|same|both|all)\b|\blet'?s\s+(?:add|order|get)\s+(?:the\s+)?(?:it|that|this|these|those|them|one|same|both|all)\b|\b(?:yeh|ye|ye\s+wala|ye\s+wali|isko|ise|inhe|unhe)\b[^.!?\n]{0,20}\b(?:order|add|mangwa\w*|daal\w*|dal\w*|le\s*lo|lelo|karo|kar\s*do)\b/i;
const REORDER_RE =
  /\b(?:order|get|reorder|repeat)\s+my\s+usual\b|\bmy\s+usual\b|\busual\s+order\b|\breorder\b|\bsame\s+as\s+(?:last|before|usual)\b|\bwahi(?:\s+order)?\b|\bphir\s+se\s+order\b/i;
const QUANTITY_EDIT_RE =
  /\b(?:make|set|change|update|increase|reduce|decrease)\s+(?:it|that|this|the\s+quantity|quantity|qty)\s*(?:to|=|:)?\s*(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b|\b(?:quantity|qty)\s*(?:to|=|:)?\s*\d{1,2}\b|\b(?:one|two|three|four|five|\d{1,2})\s+more\b|\badd\s+(?:one|two|three|four|five|\d{1,2})\s+more\b|\b(?:x|×)\s*\d{1,2}\b|\b\d{1,2}\s*(?:x|×)\b/i;
const SELECTION_RE =
  /\b(?:go\s+with|i'?ll\s+(?:take|have)|let'?s\s+(?:go\s+with|take|order|add)|give\s+me|take|order|add)\b[^.!?]{0,40}\b(?:the\s+)?(?:first|second|third|fourth|fifth)\s+(?:one|option|dish|pick|item|safe\s+option)\b|\b(?:the\s+)?(?:first|second|third)\s+(?:one|option|dish|pick)\b|\boption\s*[1-5]\b|\bnumber\s*[1-5]\b/i;
const FACT_QUESTION_RE =
  /\?|\b(?:what|which|how|does|do|is|are|can\s+you\s+tell|tell\s+me|ingredients?|allerg\w*|calories?|price|cost|compare)\b/i;
const INFO_QUESTION_RE =
  /\b(?:how\s+(?:do|can|should|would)\s+i|how\s+to|where\s+(?:do|can)\s+i|is\s+it\s+possible(?:\s+to)?|do\s+you\s+(?:have|sell|deliver)|can\s+you\s+tell|tell\s+me\s+about|what\s+is|what'?s|which\s+is|compare)\b/i;
const CART_EDIT_RE = /\b(?:remove|delete|swap|replace)\b/i;
const VAGUE_PLACEHOLDER_RE = /\b(?:something|anything|whatever|some\s+options?|any\s+options?)\b/i;
const DISCOVERY_VERB_RE =
  /\b(?:recommend|suggest(?:ions?)?|show|list|find|search|browse|explore|display|see|tell|what|which|options?|choices?|ideas?|recommendations?)\b/i;

/** Words that never identify a concrete dish in an add/order command. */
const ORDER_TARGET_GENERIC_WORDS = new Set([
  "a", "about", "accha", "acha", "add", "affordable", "aaj", "abhi", "alag",
  "allergic", "allergies", "allergy", "all", "also", "am", "an", "and", "andar",
  "another", "any", "anything", "approx", "approximately", "around", "arrive",
  "arrives", "arriving", "avoid", "batao", "bhai", "bas", "below", "best",
  "bhi", "bill", "bina", "bowl", "bowls", "breakfast", "bring", "bro", "browse",
  "budget", "but", "buy", "cafe", "can", "cart", "chahiye", "chaiye", "cheap",
  "chef", "choice", "choices", "choose", "co", "corner", "cost", "could",
  "counter", "couple", "cuisine", "cuisines", "daal", "daalo", "dal", "dalo",
  "dairy", "de", "dega", "degi", "deliver", "delivery", "dena", "denge", "dessert",
  "desserts", "dikhao", "dijiye", "diner", "dish", "dishes", "display", "do",
  "does", "dozen", "dost", "drop", "dusra", "doosra", "eat", "egg", "eggetarian",
  "eggs", "ek", "everything", "explore", "extra", "fast", "find", "first",
  "five", "food", "for", "four", "free", "fresh", "from", "gehun", "get", "give",
  "gluten", "go", "good", "grab", "grand", "great", "have", "healthy", "heavy",
  "here", "high", "home", "hot", "hotel", "hours", "house", "hub", "hum", "idea",
  "ideas", "im", "in", "include", "inr", "intolerant", "is", "it", "its", "jain",
  "jaldi", "joint", "junction", "just", "kaju", "ka", "kam", "kar", "karde",
  "kardo", "karna", "ke", "khana", "khaana", "khilao", "ki", "kindly", "kitchen",
  "ko", "koi", "kuch", "la", "lao", "le", "lelo", "less", "light", "like",
  "list", "ll", "lo", "look", "main", "mai", "mat", "max", "maximum", "may",
  "meal", "medium", "me", "mein", "menu", "mild", "minute", "minutes", "mins",
  "moongfali", "more", "mujhe", "muje", "my", "na", "nahi", "nahin", "need",
  "nice", "no", "non", "nonveg", "north", "not", "now", "nut", "nuts", "of",
  "office", "on", "one", "only", "open", "option", "options", "or", "order",
  "orders", "our", "outlet", "pe", "people", "person", "persons", "pick",
  "picks", "piece", "pieces", "pick", "place", "plate", "plates", "please",
  "pls", "plz", "plus", "point", "portion", "portions", "price", "priced",
  "pcs", "put", "quick", "quickly", "recommend", "recommendation",
  "recommendations", "recommended", "repeat", "restaurant", "restaurants",
  "rupee", "rupees", "rs", "safe", "same", "sat", "saat", "saat",
  "se", "see", "select", "serving", "servings", "sesame", "shellfish", "show",
  "sirf", "snack", "snacks", "some", "something", "soy", "soya", "spice",
  "spicy", "spot", "stuff", "suggest", "suggested", "suggestions", "surprise",
  "take", "tasty", "teekha", "tell", "ten", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "thing", "things", "third", "this",
  "those", "three", "thoda", "thodi", "time", "to", "today", "toh", "tonight",
  "too", "total", "tree", "try", "tum", "two", "under", "up", "us", "usual",
  "veg", "vegan", "vegetarian", "very", "view", "wala", "wale", "wali", "want",
  "we", "whatever", "what", "when", "where", "which", "with", "without", "would",
  "x", "yaar", "ye", "yeh", "your", "you", "zyada", "chinese", "indian",
  "italian", "mexican", "thai", "japanese", "korean", "continental", "south",
  "street", "and", "the", "mangwa", "mangwao", "mangao", "mangwa", "dost",
  "kya", "khaun", "khau", "kha", "bata", "batao", "lagta", "lagti", "hai",
  "hain", "ho", "toh", "to", "bhi", "hi", "na", "mat", "sirf", "bas", "abhi",
  "wala", "wali", "wale", "ko", "se", "mein", "me", "andar", "liye", "ek",
  "do", "teen", "char", "paanch", "chhe", "saat", "aath", "nau", "das",
  // Meal/constraint/query words that never name a concrete dish by themselves.
  "lunch", "dinner", "brunch", "supper", "protein", "filling", "hearty",
  "diet", "available", "nearby", "tiffin", "bite", "hungry", "starving",
  "craving", "crave", "feeling", "feel", "rich", "carbs", "low", "sugar",
  // Conversational confirmations/acknowledgements are never dish names.
  "yes", "yep", "yeah", "yup", "sure", "ok", "okay", "fine", "works",
  "confirm", "confirmed", "thanks", "thank", "thx", "done", "proceed",
  "continue", "haan", "ha", "ji", "theek", "thik", "chalo", "please",
  "pls", "plz",
]);

function normalizeActionText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function assistantOfferedAdd(prevAssistantMsg: string): boolean {
  const p = String(prevAssistantMsg ?? "");
  if (!p.trim()) return false;
  // A bare "yes" may confirm a specific add offer (e.g. "Shall I add Paneer
  // Tikka?"), but NEVER picks a dish from a broad "add any of these?" list,
  // a generic "add something?" prompt, or an instruction like 'say "add
  // <dish name>"'.
  if (
    /\badd\s+(?:any|one|some|a\s+few)\s+of\s+(?:these|them|those|the\s+(?:options?|picks?|dishes?))\b/i.test(
      p
    )
  ) {
    return false;
  }
  if (
    /\badd\s+(?:something|anything|a\s+(?:dish|option|item|meal|pick)|some\s+(?:dishes|options|items))\b/i.test(
      p
    )
  ) {
    return false;
  }
  const offer =
    /\b(?:want\s+me\s+to|shall\s+i|should\s+i|would\s+you\s+like\s+me\s+to|can\s+i|may\s+i)\s+add\s+(?:the\s+)?([^?.\n]{1,80})/i.exec(
      p
    );
  if (offer) {
    const obj = offer[1].trim().toLowerCase();
    if (
      /^(?:any|one|some|something|anything|a\s+(?:dish|option|item|meal|pick)|an\s+option|it\s+or|(?:the\s+)?(?:first|second|third|fourth|fifth)\s+(?:one|option|dish|pick))\b/.test(
        obj
      )
    ) {
      return false;
    }
    if (
      /\b(?:any|one|some)\s+of\s+(?:these|them|those|the\s+(?:options?|picks?|dishes?))\b/.test(
        obj
      )
    ) {
      return false;
    }
    return true;
  }
  return /\badd\s+(?:it|this|that|one)\s+to\s+(?:your|the)\s+cart\?/i.test(p);
}

function stripConstraintClauses(text: string): string {
  return text
    .replace(
      /\b(?:no|without|avoid|allergic\s+to|allergy\s+to|free\s+from|bina|nahi|nahin|mat)\b(?:\s+[\p{L}]+){0,2}/giu,
      " "
    )
    .replace(
      /\b(?:whatever|anything)\s+(?:they|you|is|looks|seems)[^.!?]*\b(?:recommend\w*|suggest\w*|good|nice|best)\b/gi,
      " "
    )
    .replace(/\bsurprise\s+me\b|\bchef'?s\s+choice\b/gi, " ");
}

function hasNamedDishTarget(text: string): boolean {
  const cleaned = stripConstraintClauses(text);
  const tokens = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.some((tok) => {
    if (tok.length < 2 || /^\d+$/.test(tok)) return false;
    return !ORDER_TARGET_GENERIC_WORDS.has(tok);
  });
}

/** True for "something else" / "different dish" / "other options" requests. */
export function isAlternativeDishRequest(text: unknown): boolean {
  const t = normalizeActionText(text);
  if (!t || t.length > 260) return false;
  return ALTERNATIVE_DISH_RE.test(t);
}

/** True for request text that relies on placeholders ("something", "anything", "whatever"). */
export function isVagueDiscoveryRequest(text: unknown): boolean {
  const t = normalizeActionText(text);
  if (!t || t.length > 320) return false;
  return VAGUE_PLACEHOLDER_RE.test(t);
}

/** True for open-ended browse, recommend, or filter-only discovery queries. */
export function isDiscoveryBrowseRequest(text: unknown): boolean {
  const t = normalizeActionText(text);
  if (!t || t.length > 320) return false;
  return (
    ALTERNATIVE_DISH_RE.test(t) ||
    EXPLORE_BROWSE_RE.test(t) ||
    FILTER_CONSTRAINT_RE.test(t)
  );
}

/**
 * True only when the user explicitly asks to add/select/order a concrete dish
 * (or confirms an add offer / edits an existing quantity). Discovery, filter,
 * browse, and "something else" queries return false so they stay read-only.
 */
export function hasExplicitDishAction(
  text: unknown,
  prevAssistantMsg = ""
): boolean {
  const t = normalizeActionText(text);
  if (!t || t.length > 400) return false;
  if (isAlternativeDishRequest(t)) return false;
  if (REORDER_RE.test(t)) return true;
  if (QUANTITY_EDIT_RE.test(t)) return true;
  if (CART_EDIT_RE.test(t)) return true;
  if (SELECTION_RE.test(t)) return true;
  if (PURE_BARE_CONFIRM_RE.test(t)) return assistantOfferedAdd(prevAssistantMsg);

  if (/\b(?:order|get|take|buy)\s+(?:from|at)\b/i.test(t)) return false;
  if (VAGUE_PLACEHOLDER_RE.test(t)) return false;
  if (INFO_QUESTION_RE.test(t)) return false;
  if (
    /\b(?:whatever|anything)\s+(?:they|you|is|looks|seems)\b|\bsurprise\s+me\b|\bchef'?s\s+choice\b/i.test(
      t
    )
  ) {
    return false;
  }

  const strongVerb =
    STRONG_ACTION_VERB_RE.test(t) ||
    /\bi'?ll\s+(?:take|have|order|get)\b|\blet'?s\s+(?:add|order|get)\b|\bcan\s+(?:i|you)\s+(?:get|add|order)\b/i.test(
      t
    );
  const softWant = SOFT_WANT_RE.test(t);
  const browse = isDiscoveryBrowseRequest(t);
  const explore = EXPLORE_BROWSE_RE.test(t);
  const pronounTarget = TARGET_PRONOUN_RE.test(t);
  const namedTarget = hasNamedDishTarget(t);
  const factQuestion = FACT_QUESTION_RE.test(t);

  if (strongVerb) {
    if (browse && !pronounTarget && !namedTarget) return false;
    return pronounTarget || namedTarget;
  }
  if (softWant) {
    if (factQuestion) return false;
    if (!pronounTarget && (explore || DISCOVERY_VERB_RE.test(t) || !namedTarget)) {
      return false;
    }
    return true;
  }
  // Exact dish selection without an explicit verb ("chicken biryani for two",
  // "egg fried rice please") is allowed only when it names a concrete dish and
  // is not open-ended browse/recommendation/question wording.
  if (namedTarget && !explore && !factQuestion && !DISCOVERY_VERB_RE.test(t)) {
    return true;
  }
  return false;
}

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
  const alternativeCue = isAlternativeDishRequest(plain);
  const hardSearchFilter =
    /₹\s*\d|\b(?:under|below|less\s+than|within|max(?:imum)?|up\s+to|budget|around)\b[^.!?\n]{0,12}\d|\b\d+\s*(?:rupees?|rs\.?|inr)\b|\b\d+\s*(?:min|mins|minutes)\b|\b(?:no|without|allergic\s+to|allergy\s+to|avoid)\b/i.test(
      plain
    );
  const discoveryCue = DISCOVERY_RE.test(plain);
  const explicitDishAction = hasExplicitDishAction(plain, prevAssistantMsg);
  const browseOnly =
    !userMentions.length &&
    !implicit.matched &&
    !pronounOrder &&
    (alternativeCue || discoveryCue || isDiscoveryBrowseRequest(plain)) &&
    !explicitDishAction;
  const unknownNamedTargets =
    strongAdd && !implicit.matched && !pronounOrder && !asksFact && !alternativeCue && !browseOnly
      ? extractUnknownDishNames(plain, userMentionMatches)
      : [];
  const unknownOnly =
    !userMentions.length && !implicit.matched && !pronounOrder && unknownNamedTargets.length > 0;

  // "order something else" / "something else" / "different dish" / "other
  // options" are discovery/alternative-menu requests — NEVER literal dish
  // names. Exclude dishes already shown or added so the reply offers genuinely
  // different safe options from the active menu.
  if (alternativeCue && !explicitDishAction) {
    return {
      context: ctx,
      ...emptyTargetFields,
      wantsAdd: false,
      isInquiry: true,
      asksOtherRestaurant: false,
      matchedDishes: [],
      selectionMode: "top",
      discovery: true,
      alternative: true,
      excludeDishNames: dedupeNames([
        ...recommendedNames,
        ...assistantMentions,
        ...userMentions,
        ...getRememberedDiscoveryDishes(targetUserId, ctx.restaurantId),
      ]),
      requestedCategory: category,
    };
  }

  // Discovery/recommendation request against the active prior menu. Read-only:
  // never adds to cart. Budget/ETA/allergen-filtered searches go to the normal
  // read-only search path so the backend parses those constraints instead of
  // silently ignoring them.
  if (browseOnly) {
    if (hardSearchFilter || DISCOVERY_OTHER_RE.test(plain)) return null;
    return {
      context: ctx,
      ...emptyTargetFields,
      wantsAdd: false,
      isInquiry: true,
      asksOtherRestaurant: false,
      matchedDishes: [],
      selectionMode: "top",
      discovery: true,
      alternative: false,
      excludeDishNames: [],
      requestedCategory: category,
    };
  }

  // Placeholder wording ("order something with paneer", "add anything tasty")
  // is never a concrete named dish: route it to read-only discovery/search
  // instead of letting unknown-dish extraction turn "something paneer" into a
  // cart target.
  if (VAGUE_PLACEHOLDER_RE.test(plain)) return null;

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
    alternative: false,
    excludeDishNames: [],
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
  const alternativeNote = plan?.alternative
    ? `\nThis is an alternative discovery request ("something else"/"different dish"/"other options"). Present different safe dishes from this menu and skip dishes already shown${
        plan.excludeDishNames?.length ? ` (${plan.excludeDishNames.join(", ")})` : ""
      } or already in the cart. Do NOT call add_to_cart on this turn.`
    : "";
  return `[PRIOR_TURN_MENU_CONTEXT]
The user's latest message follows up on the menu from ${name}(restaurantId: ${ctx.restaurantId}) shown in your immediately previous turn.${matched}
Cached dishes from that get_menu result (these dishes existed on the menu; NEVER say a listed dish is "not on the menu"): ${summary || "call get_menu to verify"}.
Rules:
- Call get_menu with restaurantId "${ctx.restaurantId}" FIRST. Do NOT call search_restaurants or switch to another restaurant; the active menu is locked unless the user explicitly asked for another restaurant/place.
- Discovery/browse/alternative requests are read-only: present different safe options and ask which to add; NEVER call add_to_cart unless the user explicitly asks to add/select/order a specific dish or confirms one you presented.
- Use the exact dishId from this turn's get_menu result for any add_to_cart or quantity change.
- If the matched dish is unsafe for diet/allergens, state the exact guardrail reason, keep the cart unchanged, and offer only safe dishes from this menu.${alternativeNote}`;
}
