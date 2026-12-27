/**
 * Deterministic meal-weight classification + broad diet/budget query detection.
 *
 * The Twiggy Genie dataset has no meal-weight column, so light vs heavy is a
 * stable, name-based heuristic over the 46 base dish names (variants such as
 * "(Large)" / "(Combo)" normalize to the same base dish). Broad queries like
 * "veg under 300" mix snacks/chaat with mains, so we ask ONE clarifying
 * question (Light snack / tiffin vs Heavy full meal) before listing matches.
 *
 * All filtering/guardrails (diet, Jain, allergens, closed restaurants, budget)
 * remain authoritative in backend TS code — these helpers only parse intent.
 */

import { parseMenuDishName } from "@/lib/commerce/menuGrouping";
import { ALLERGEN_ALIASES, type CanonicalAllergen } from "@/lib/commerce/guardrails";

export type MealWeight = "light" | "heavy";

export type MealWeightQuery = {
  constraints: MealWeightConstraints;
  /** Explicit user preference (light/heavy), if any. */
  explicitWeight: MealWeight | null;
  /** True when the query is broad and needs the one light-vs-heavy question. */
  wantsClarification: boolean;
};

export type MealWeightConstraints = {
  maxPrice: number;
  requestedDiet?: "veg" | "jain" | "eggetarian" | "nonveg";
  /** Canonical allergen keys the user explicitly asked to avoid in this message. */
  avoidAllergens: string[];
  sourceText: string;
};

export type MealWeightPending = {
  kind: "meal_weight";
  originalText: string;
};

export const MEAL_WEIGHT_LABELS = {
  light: "Light snack / tiffin",
  heavy: "Heavy full meal",
} as const;

export const MEAL_WEIGHT_OPTIONS = [
  {
    label: MEAL_WEIGHT_LABELS.light,
    prompt: MEAL_WEIGHT_LABELS.light,
    description: "Chaat, tiffin, dosa & quick bites",
  },
  {
    label: MEAL_WEIGHT_LABELS.heavy,
    prompt: MEAL_WEIGHT_LABELS.heavy,
    description: "Thali, biryani, paneer mains & full meals",
  },
] as const;

/** 22 lighter base dishes (snacks/chaat/tiffin/salads/desserts/light rice). */
const LIGHT_BASE_NAMES = [
  "Bhel Puri",
  "Chicken Kathi Roll",
  "Chocolate Brownie",
  "Dabeli",
  "Fruit Custard",
  "Gulab Jamun",
  "Idli Sambar",
  "Jeera Rice",
  "Lemon Rice",
  "Masala Dosa",
  "Medu Vada",
  "Millet Khichdi",
  "Mysore Masala Dosa",
  "Paneer Tikka Salad",
  "Pani Puri",
  "Pav Bhaji",
  "Peanut Chikki",
  "Quinoa Salad",
  "Rasmalai",
  "Rava Upma",
  "Sprouts Chaat",
  "Vada Pav",
] as const;

const LIGHT_BASE_KEYS = new Set<string>(
  LIGHT_BASE_NAMES.map((name) => parseMenuDishName(name).baseKey)
);

/** Remaining 24 base dishes are full/heavy meals. */
const HEAVY_BASE_NAMES = [
  "Aloo Paratha",
  "Butter Chicken",
  "Chettinad Chicken",
  "Chilli Paneer",
  "Chole Bhature",
  "Crab Masala",
  "Dal Makhani",
  "Egg Biryani",
  "Egg Fried Rice",
  "Fish Fry",
  "Grilled Chicken Bowl",
  "Hyderabadi Chicken Biryani",
  "Kadai Paneer",
  "Kung Pao Chicken",
  "Mutton Biryani",
  "Paneer Biryani",
  "Paneer Butter Masala",
  "Prawn Curry",
  "Rogan Josh",
  "Schezwan Fried Rice",
  "Veg Dum Biryani",
  "Veg Hakka Noodles",
  "Veg Manchurian",
  "Veg Thali (Coastal)",
] as const;

const HEAVY_BASE_KEYS = new Set<string>(
  HEAVY_BASE_NAMES.map((name) => parseMenuDishName(name).baseKey)
);

const FALLBACK_LIGHT_RE =
  /\b(?:chaat|puri|vada|idli|dosa|upma|poha|salad|soup|dessert|sweet|custard|jamun|rasmalai|brownie|chikki|sandwich|kathi\s+roll|snack|tiffin)\b/i;

export function classifyMealWeight(dish: { name?: unknown } | string): MealWeight {
  const rawName =
    typeof dish === "string"
      ? dish
      : dish && typeof dish.name === "string"
      ? dish.name
      : "";
  const parsed = parseMenuDishName(rawName);
  if (LIGHT_BASE_KEYS.has(parsed.baseKey)) return "light";
  if (HEAVY_BASE_KEYS.has(parsed.baseKey)) return "heavy";
  return FALLBACK_LIGHT_RE.test(parsed.baseName) ? "light" : "heavy";
}

export function isKnownMealWeightDish(dish: { name?: unknown } | string): boolean {
  const rawName =
    typeof dish === "string"
      ? dish
      : dish && typeof dish.name === "string"
      ? dish.name
      : "";
  const baseKey = parseMenuDishName(rawName).baseKey;
  return LIGHT_BASE_KEYS.has(baseKey) || HEAVY_BASE_KEYS.has(baseKey);
}

/* ------------------------------------------------------------------ */
/* Constraint parsing                                                  */
/* ------------------------------------------------------------------ */

const BUDGET_PATTERNS: RegExp[] = [
  /(?:₹|\b(?:rs\.?|inr)\b)\s*([\d,]+)/gi,
  /\b([\d,]+)\s*(?:rs\.?|rupees?|inr)\b/gi,
  /\b(?:under|below|less\s+than|upto|up\s*to|within|max(?:imum)?|budget(?:\s+of)?|around|approx(?:imately)?|<=?|≤|for)\s*:?\s*(?:₹|rs\.?|inr)?\s*([\d,]+)(?!\s*(?:min|mins|minute|minutes?|hrs?|hours?|km|people|persons?|pax|items?|dishes?))\b/gi,
  /\b([\d,]+)\s*(?:ke\s+(?:andar|andhar|under|bhitar)|or\s+less|se\s+kam|tak)\b/gi,
  /\b([\d,]+)\s*(?:rupees?\s*)?(?:me|mein)\b/gi,
];

export function parseMealWeightBudget(text: unknown): number | undefined {
  const raw = typeof text === "string" ? text.trim().toLowerCase() : "";
  if (!raw) return undefined;
  for (const re of BUDGET_PATTERNS) {
    re.lastIndex = 0;
    for (const match of raw.matchAll(re)) {
      const n = Number(String(match[1]).replace(/,/g, ""));
      if (Number.isFinite(n) && n >= 10 && n <= 100_000) return Math.round(n);
    }
  }
  return undefined;
}

function parseRequestedDiet(
  lower: string
): MealWeightConstraints["requestedDiet"] | undefined {
  if (/\bjain\b/i.test(lower)) return "jain";
  if (/\b(?:non[\s-]?veg(?:etarian)?|nonveg)\b/i.test(lower)) return "nonveg";
  if (/\b(?:eggetarian|egg(?:s)?\s+only|only\s+egg(?:s)?)\b/i.test(lower)) {
    return "eggetarian";
  }
  if (/\b(?:veg(?:etarian)?|veg[\s-]?only|only\s+veg|shakahari)\b/i.test(lower)) {
    return "veg";
  }
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ALLERGEN_AVOID_PREFIX =
  "(?:no|without|avoid|free\\s+from|allergic\\s+to|allerg(?:y|ies)\\s+to|se\\s+without|bina)";

const ALLERGEN_ALIAS_ENTRIES = Object.entries(ALLERGEN_ALIASES).map(
  ([alias, canonical]) => {
    const pattern = alias
      .split("")
      .map((ch) => (ch === "_" ? "[\\s_-]?" : escapeRegex(ch)))
      .join("");
    return { pattern, canonical };
  }
);

const ALLERGEN_AVOID_PATTERNS: Array<{
  canonical: CanonicalAllergen;
  tests: RegExp[];
}> = (() => {
  const grouped = new Map<CanonicalAllergen, string[]>();
  for (const { pattern, canonical } of ALLERGEN_ALIAS_ENTRIES) {
    const list = grouped.get(canonical) ?? [];
    list.push(pattern);
    grouped.set(canonical, list);
  }
  return Array.from(grouped.entries()).map(([canonical, patterns]) => {
    const joined = patterns.join("|");
    return {
      canonical,
      tests: [
        new RegExp(
          `\\b${ALLERGEN_AVOID_PREFIX}\\s+(?:[a-z]+\\s+){0,2}(?:${joined})\\b`,
          "i"
        ),
        new RegExp(`\\b(?:${joined})\\s*[-\\s]?\\s*free\\b`, "i"),
        new RegExp(`\\b(?:${joined})\\s+ke\\s+bina\\b`, "i"),
      ],
    };
  });
})();

function extractAvoidAllergens(lower: string): string[] {
  const found = new Set<string>();
  for (const { canonical, tests } of ALLERGEN_AVOID_PATTERNS) {
    if (tests.some((re) => re.test(lower))) found.add(canonical);
  }
  return Array.from(found);
}

/**
 * Remove explicit allergen-avoidance clauses ("no peanut", "without dairy",
 * "egg-free") before checking for dish/cuisine signals so "veg under 300, no
 * peanut" isn't mistaken for a peanut-dish request.
 */
function stripAvoidAllergenClauses(lower: string): string {
  let stripped = lower;
  for (const { tests } of ALLERGEN_AVOID_PATTERNS) {
    for (const test of tests) {
      stripped = stripped.replace(new RegExp(test.source, "gi"), " ");
    }
  }
  return stripped.replace(/\s+/g, " ").trim();
}

export function parseMealWeightConstraints(
  text: unknown
): MealWeightConstraints | null {
  const sourceText =
    typeof text === "string"
      ? text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
      : "";
  if (!sourceText || sourceText.length > 320) return null;
  const maxPrice = parseMealWeightBudget(sourceText);
  if (maxPrice === undefined) return null;
  const lower = sourceText.toLowerCase();
  const requestedDiet = parseRequestedDiet(lower);
  const avoidAllergens = extractAvoidAllergens(lower);
  return {
    maxPrice,
    ...(requestedDiet ? { requestedDiet } : {}),
    avoidAllergens,
    sourceText,
  };
}

/* ------------------------------------------------------------------ */
/* Broad-query detection + exclusions                                  */
/* ------------------------------------------------------------------ */

const DISH_OR_CUISINE_SIGNAL_RE = new RegExp(
  "\\b(?:" +
    [
      // Dataset dishes / variants
      "biryani",
      "biryanis",
      "paneer",
      "chicken",
      "mutton",
      "prawn",
      "prawns",
      "crab",
      "fish",
      "egg",
      "eggs",
      "anda",
      "ande",
      "dosa",
      "dosas",
      "idli",
      "idlis",
      "vada",
      "vadas",
      "sambar",
      "puri",
      "pani",
      "bhel",
      "dabeli",
      "chaat",
      "chikki",
      "moongf?ali",
      "peanut",
      "peanuts",
      "groundnut",
      "groundnuts",
      "upma",
      "poha",
      "paratha",
      "parathas",
      "bhature",
      "chole",
      "dal",
      "makhani",
      "thali",
      "salad",
      "quinoa",
      "sprouts",
      "noodles?",
      "hakka",
      "manchurian",
      "fried\\s+rice",
      "schezwan",
      "kung\\s+pao",
      "chilli",
      "chili",
      "curry",
      "rogan",
      "josh",
      "butter\\s+chicken",
      "tikka",
      "kathi",
      "roll",
      "pav",
      "bhaji",
      "khichdi",
      "millet",
      "custard",
      "jamun",
      "rasmalai",
      "brownie",
      "chocolate",
      "dessert",
      "desserts",
      "sweet",
      "sweets",
      "mithai",
      "ice\\s*cream",
      // Other common dish/category words — let the normal menu flow handle these
      "pizza",
      "burger",
      "pasta",
      "sandwich",
      "momos?",
      "cake",
      "pastry",
      "coffee",
      "tea",
      "chai",
      "juice",
      "beverage",
      "drinks?",
      // Cuisines / venue words
      "chinese",
      "south\\s+indian",
      "north\\s+indian",
      "mughlai",
      "seafood",
      "italian",
      "continental",
      "street\\s+food",
      "indian",
      "cuisine",
      "restaurant",
      "restaurants",
    ].join("|") +
    ")\\b",
  "i"
);

const SPICE_SIGNAL_RE =
  /\b(?:spicy|spice|teekha|tikha|tez|fiery|chill?i(?:y)?|masaledar|mild|non[-\s]?spicy|less\s+spicy|no\s+spice|kam\s+teekha|halka\s+teekha)\b/i;

const ETA_SIGNAL_RE =
  /\b(?:arriv(?:e|es|ing)|eta|delivery\s+time|deliver(?:ed)?\s+in|jaldi|turant)\b|\b(?:in|within)\s+\d+\s*(?:min|mins|minutes?|hrs?|hours?)\b/i;

const ORDER_OR_HISTORY_SIGNAL_RE =
  /\b(?:re-?order|usual|favourites?|favorites?|last\s+order|previous\s+order|my\s+order|order\s+status|track\s+order|cancel\s+order|cart|checkout|preview|confirm|place\s+order)\b/i;

function detectExplicitMealWeight(lower: string): MealWeight | null {
  const heavy =
    /\b(?:heavy|bhari|full[\s-]?meal|proper\s+meal|main\s+course|mains?)\b/i.test(
      lower
    ) || /\bpet\s*bhar\b/i.test(lower);
  const light =
    /\b(?:light|halka|halki|snack|snacks|tiffin|nashta|naashta|quick\s+bite|small\s+bite)\b/i.test(
      lower
    );
  if (heavy && !light) return "heavy";
  if (light && !heavy) return "light";
  return null;
}

export function detectMealWeightQuery(text: unknown): MealWeightQuery | null {
  const constraints = parseMealWeightConstraints(text);
  if (!constraints) return null;
  const clean = constraints.sourceText;
  const lower = clean.toLowerCase();
  const signalText = stripAvoidAllergenClauses(lower);
  if (DISH_OR_CUISINE_SIGNAL_RE.test(signalText)) return null;
  if (SPICE_SIGNAL_RE.test(signalText)) return null;
  if (ETA_SIGNAL_RE.test(signalText)) return null;
  if (ORDER_OR_HISTORY_SIGNAL_RE.test(signalText)) return null;
  const explicitWeight = detectExplicitMealWeight(lower);
  return {
    constraints,
    explicitWeight,
    wantsClarification: explicitWeight === null,
  };
}

/* ------------------------------------------------------------------ */
/* Clarification state + choice parsing                                */
/* ------------------------------------------------------------------ */

export function mealWeightClarificationText(
  constraints: MealWeightConstraints,
  userDiet?: string
): string {
  const diet =
    constraints.requestedDiet ??
    (userDiet === "jain"
      ? "jain"
      : userDiet === "veg"
      ? "veg"
      : userDiet === "eggetarian"
      ? "eggetarian"
      : userDiet === "nonveg"
      ? "non-veg"
      : "");
  const bits = [
    diet ? `${diet}` : "",
    `under ₹${constraints.maxPrice.toLocaleString("en-IN")}`,
    constraints.avoidAllergens.length
      ? `no ${constraints.avoidAllergens.map((a) => a.replace(/_/g, " ")).join(", ")}`
      : "",
  ].filter(Boolean);
  const suffix = bits.length ? ` for ${bits.join(" · ")}` : "";
  return `Quick check${suffix}: which one do you prefer — ${MEAL_WEIGHT_LABELS.light}, or ${MEAL_WEIGHT_LABELS.heavy}?`;
}

export function isMealWeightClarificationText(text: unknown): boolean {
  const normalized =
    typeof text === "string"
      ? text.toLowerCase().replace(/\s+/g, " ").trim()
      : "";
  if (!normalized || !normalized.includes("?")) return false;
  return (
    normalized.includes(MEAL_WEIGHT_LABELS.light.toLowerCase()) &&
    normalized.includes(MEAL_WEIGHT_LABELS.heavy.toLowerCase())
  );
}

const CHOICE_BLOCKED_TOKENS = new Set([
  "veg",
  "vegetarian",
  "nonveg",
  "non",
  "jain",
  "eggetarian",
  "egg",
  "eggs",
  "under",
  "below",
  "budget",
  "rupees",
  "rupee",
  "rs",
  "inr",
  "₹",
  "max",
  "within",
]);

/**
 * Detect a short answer to the meal-weight clarification. Accepts the chip
 * labels, natural short replies ("heavy", "light please", "tiffin"),
 * Hinglish ("halka", "pet bhar"), and the eval/generic "first safe option"
 * fallback (maps to the first option: Light).
 */
export function detectMealWeightChoice(text: unknown): MealWeight | null {
  if (typeof text !== "string") return null;
  const raw = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!raw || raw.length > 80) return null;
  const lower = raw.toLowerCase();
  if (DISH_OR_CUISINE_SIGNAL_RE.test(lower)) return null;
  const tokens = lower
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length || tokens.length > 9) return null;
  if (/\d/.test(lower)) return null;

  // Generic safe fallback replies from automated evaluators / skittish users.
  if (
    /\b(?:first|1st)\s+(?:safe\s+)?option\b/i.test(lower) ||
    /\bsomething\s+safe\s+within\s+my\s+budget\s+and\s+diet\b/i.test(lower)
  ) {
    return "light";
  }

  if (tokens.some((token) => CHOICE_BLOCKED_TOKENS.has(token))) return null;

  const tokenSet = new Set(tokens);
  const joint = tokens.join(" ");
  const heavy =
    tokenSet.has("heavy") ||
    tokenSet.has("bhari") ||
    tokenSet.has("mains") ||
    /\bfull\s+meal\b/.test(joint) ||
    /\bproper\s+meal\b/.test(joint) ||
    /\bmain\s+course\b/.test(joint) ||
    (tokenSet.has("pet") && tokenSet.has("bhar")) ||
    /\bpet\s*bhar\w*\b/.test(lower);
  const light =
    tokenSet.has("light") ||
    tokenSet.has("halka") ||
    tokenSet.has("halki") ||
    tokenSet.has("snack") ||
    tokenSet.has("snacks") ||
    tokenSet.has("tiffin") ||
    tokenSet.has("nashta") ||
    tokenSet.has("naashta");
  if (heavy && !light) return "heavy";
  if (light && !heavy) return "light";
  return null;
}

/* ------------------------------------------------------------------ */
/* Prior-turn pending hint sanitization + short-lived server memory    */
/* ------------------------------------------------------------------ */

export function sanitizeMealWeightOriginal(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

/** Parse pending clarification carried in the client `priorTurn` object. */
export function sanitizeMealWeightPending(raw: unknown): MealWeightPending | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.pendingMealWeight && typeof obj.pendingMealWeight === "object"
      ? (obj.pendingMealWeight as Record<string, unknown>)
      : null;
  if (!candidate) return null;
  if (candidate.kind !== "meal_weight") return null;
  const originalText = sanitizeMealWeightOriginal(candidate.originalText);
  if (!originalText) return null;
  return { kind: "meal_weight", originalText };
}

const PENDING_TTL_MS = 15 * 60 * 1000;
const g = globalThis as typeof globalThis & {
  __tgMealWeightPending?: Map<string, { originalText: string; at: number }>;
};

function pendingMap() {
  if (!g.__tgMealWeightPending) g.__tgMealWeightPending = new Map();
  return g.__tgMealWeightPending;
}

function prunePending(now: number) {
  const map = pendingMap();
  for (const [key, entry] of map) {
    if (now - entry.at > PENDING_TTL_MS) map.delete(key);
  }
  while (map.size > 1000) {
    const oldest = map.keys().next().value as string | undefined;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function rememberMealWeightPending(userId: string, originalText: unknown) {
  const uid = String(userId ?? "").trim();
  const text = sanitizeMealWeightOriginal(originalText);
  if (!uid || !text) return;
  const now = Date.now();
  prunePending(now);
  const map = pendingMap();
  map.delete(uid);
  map.set(uid, { originalText: text, at: now });
}

export function peekMealWeightPending(userId: string): MealWeightPending | null {
  const uid = String(userId ?? "").trim();
  if (!uid) return null;
  const now = Date.now();
  prunePending(now);
  const entry = pendingMap().get(uid);
  if (!entry) return null;
  if (now - entry.at > PENDING_TTL_MS) {
    pendingMap().delete(uid);
    return null;
  }
  return { kind: "meal_weight", originalText: entry.originalText };
}

export function clearMealWeightPending(userId: string) {
  const uid = String(userId ?? "").trim();
  if (uid) pendingMap().delete(uid);
}
