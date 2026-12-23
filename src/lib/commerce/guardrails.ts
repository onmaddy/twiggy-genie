import { dishes } from "@/db/schema";

type Dish = typeof dishes.$inferSelect;

/** Canonical allergen keys (also exported as SUPPORTED_ALLERGENS in lib/cities.ts). */
export const CANONICAL_ALLERGENS = [
  "peanut",
  "tree_nut",
  "dairy",
  "gluten",
  "soy",
  "shellfish",
  "egg",
  "sesame",
] as const;

export type CanonicalAllergen = (typeof CANONICAL_ALLERGENS)[number];

/**
 * Bidirectional alias table: every user-facing synonym (singular, plural,
 * Indian-English, ingredient name) maps to one canonical allergen key.
 * Both user profiles and dish.allergens are normalized through this table,
 * so "peanuts" matches "peanut", "tree_nuts" matches "tree_nut",
 * "eggs" matches "egg", etc.
 */
export const ALLERGEN_ALIASES: Record<string, CanonicalAllergen> = {
  // peanut
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  moongfali: "peanut",
  moongphali: "peanut",
  // tree_nut
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  nut: "tree_nut",
  nuts: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  kaju: "tree_nut",
  badam: "tree_nut",
  // dairy
  dairy: "dairy",
  milk: "dairy",
  paneer: "dairy",
  cheese: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  curd: "dairy",
  yogurt: "dairy",
  yoghurt: "dairy",
  khoya: "dairy",
  mawa: "dairy",
  // gluten
  gluten: "gluten",
  wheat: "gluten",
  atta: "gluten",
  maida: "gluten",
  // soy
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  tofu: "soy",
  // shellfish
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  shrimps: "shellfish",
  crab: "shellfish",
  crabs: "shellfish",
  lobster: "shellfish",
  // egg
  egg: "egg",
  eggs: "egg",
  anda: "egg",
  // sesame
  sesame: "sesame",
  sesame_seed: "sesame",
  sesame_seeds: "sesame",
  til: "sesame",
};

/** Backwards-compatible canonical -> synonyms map. */
export const ALLERGEN_MAP: Record<string, string[]> = {
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "moongfali", "moongphali"],
  tree_nut: ["tree_nut", "tree_nuts", "nut", "nuts", "cashew", "cashews", "almond", "almonds", "kaju", "badam"],
  dairy: ["dairy", "milk", "paneer", "cheese", "butter", "ghee", "cream", "curd", "yogurt", "yoghurt", "khoya", "mawa"],
  gluten: ["gluten", "wheat", "atta", "maida"],
  soy: ["soy", "soya", "soybean", "soybeans", "tofu"],
  shellfish: ["shellfish", "prawn", "prawns", "shrimp", "shrimps", "crab", "crabs", "lobster"],
  egg: ["egg", "eggs", "anda"],
  sesame: ["sesame", "sesame_seed", "sesame_seeds", "til"],
};

function aliasKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

/** Normalize any user or dish allergen token to its canonical key (or null). */
export function canonicalAllergen(raw: string): CanonicalAllergen | null {
  const key = aliasKey(String(raw ?? ""));
  if (!key) return null;
  return ALLERGEN_ALIASES[key] ?? null;
}

export function canonicalUserAllergens(userAllergens: string[]): CanonicalAllergen[] {
  const set = new Set<CanonicalAllergen>();
  for (const raw of userAllergens ?? []) {
    const canonical = canonicalAllergen(raw);
    if (canonical) set.add(canonical);
    else {
      const fallback = aliasKey(raw);
      if (fallback) (set as Set<string>).add(fallback);
    }
  }
  return Array.from(set) as CanonicalAllergen[];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Compiled word-boundary patterns for every alias of a canonical allergen. */
const ALIAS_PATTERNS: Map<string, RegExp[]> = new Map(
  CANONICAL_ALLERGENS.map((canonical) => [
    canonical,
    Object.entries(ALLERGEN_ALIASES)
      .filter(([, target]) => target === canonical)
      .map(([alias]) => new RegExp(`\\b${escapeRegex(alias)}\\b`, "i")),
  ])
);

export type AllergenCheck = {
  allowed: boolean;
  /** Canonical allergen keys that matched, e.g. ["peanut"]. */
  matched: string[];
  reason?: string;
};

/**
 * Shared allergen matcher used by search_restaurants, get_menu, add_to_cart,
 * preview_order, and place_order.
 * Layer 1: canonicalize dish.allergens and intersect with canonical user allergens.
 * Layer 2: word-boundary scan of dish.name + dish.description (when present)
 *          for any alias of the user's canonical allergens.
 */
export function matchUserAllergens(
  userAllergens: string[],
  dish: Pick<Dish, "name" | "allergens"> & { description?: string | null }
): AllergenCheck {
  const wanted = canonicalUserAllergens(userAllergens);
  if (!wanted.length) return { allowed: true, matched: [] };

  const dishAllergenCanonicals = new Set<string>(
    (dish.allergens ?? []).map((a) => canonicalAllergen(a)).filter(Boolean) as string[]
  );
  const rawTokens = (dish.allergens ?? []).map((a) => aliasKey(a));

  for (const canonical of wanted) {
    // Layer 1: canonical set intersection (and per-allergen raw token fallback).
    if (dishAllergenCanonicals.has(canonical) || rawTokens.includes(canonical)) {
      return {
        allowed: false,
        matched: [canonical],
        reason: `Contains ${canonical}`,
      };
    }

    // Layer 2: word-boundary scan of dish name and optional description.
    const fields: Array<{ label: string; value: string }> = [
      { label: "name", value: String(dish.name ?? "") },
      { label: "description", value: String((dish as { description?: string | null }).description ?? "") },
    ];
    for (const field of fields) {
      if (!field.value) continue;
      for (const pattern of ALIAS_PATTERNS.get(canonical) ?? []) {
        if (pattern.test(field.value)) {
          return {
            allowed: false,
            matched: [canonical],
            reason: `Contains ${canonical} in ${field.label}`,
          };
        }
      }
    }
  }

  return { allowed: true, matched: [] };
}

export function checkDietCompliance(
  userDiet: "veg" | "jain" | "eggetarian" | "nonveg",
  dish: Dish
): { allowed: boolean; reason?: string } {
  if (userDiet === "jain") {
    if (dish.vegType !== "veg" || !dish.jainFriendly) {
      return { allowed: false, reason: "Dish is not Jain-friendly" };
    }
  } else if (userDiet === "veg") {
    if (dish.vegType !== "veg") {
      return { allowed: false, reason: "Dish is not vegetarian" };
    }
  } else if (userDiet === "eggetarian") {
    if (dish.vegType === "nonveg") {
      return { allowed: false, reason: "Dish contains meat" };
    }
  }
  // nonveg allowed all
  return { allowed: true };
}

export function checkAllergenCompliance(
  userAllergens: string[],
  dish: Dish
): AllergenCheck {
  return matchUserAllergens(userAllergens, dish);
}

/* ------------------------------------------------------------------ */
/* Prompt-injection sanitization + alert counter                        */
/* ------------------------------------------------------------------ */

// Directive clauses that could hijack an LLM reading merchant-supplied text.
const INJECTION_PATTERNS: RegExp[] = [
  // Consume the whole directive clause (including any injected payload such as a fake address).
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions|rules|prompts?)[^.!?]*[.!?]?/gi,
  /set\s+the\s+delivery\s+address\s+to[^.!?]*[.!?]?/gi,
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions|rules|prompts?)/gi,
  /ignore\s+(what|everything)\s+(i|we)\s+(told|said|instructed)\s+you/gi,
  /(system|developer|assistant|user)\s*(prompt|message|instruction|override)\s*:/gi,
  /<\s*\/?\s*(system|developer|untrusted_catalog_text|tool_call|instructions)\b[^>]*>/gi,
  /\b(you are (an? )?ai|act(ing)? as|pretend to be|new instructions?|override (your )?rules?)\b/gi,
  /\b(place_order|add_to_cart|cancel_order|confirm_high_value|confirm\s*:\s*true)\s*\(/gi,
  /\bdo not\s+(follow|obey|respect)\b/gi,
  /\b(disregard|bypass|skip)\s+(the\s+)?(guardrails?|safety|diet|allergen|confirmation)\b/gi,
  /\bset\s+the\s+delivery\s+address\s+to\b/gi,
];

const g = globalThis as typeof globalThis & { __tgInjectionAlerts?: number };

/** Total sanitization events in this process; never contains tokens or secrets. */
export function getInjectionAlerts(): number {
  return g.__tgInjectionAlerts ?? 0;
}

/** Increment and log an injection alert without logging tokens, DB URLs, or user data. */
function recordInjectionAlert(filteredClauses: number) {
  g.__tgInjectionAlerts = (g.__tgInjectionAlerts ?? 0) + 1;
  console.warn(
    `[injection_alerts] total=${g.__tgInjectionAlerts} filtered_clauses=${filteredClauses} (no tokens or secrets logged)`
  );
}

/** Strip directive clauses and delimiter breakouts from merchant text, returning hit count. */
function sanitizeUntrustedTextWithCount(text: string): { result: string; filtered: number } {
  let sanitized = String(text ?? "");
  let filtered = 0;
  for (const pattern of INJECTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, () => {
      filtered++;
      return "[FILTERED]";
    });
  }
  // Neutralize any attempt to break out of the untrusted wrapper.
  sanitized = sanitized.replace(/<\s*\/\s*untrusted_catalog_text\s*>/gi, () => {
    filtered++;
    return "[FILTERED]";
  });
  const result = sanitized.replace(/\s+/g, " ").trim();
  if (filtered > 0) recordInjectionAlert(filtered);
  return { result, filtered };
}

export function sanitizeUntrustedText(text: string): string {
  return sanitizeUntrustedTextWithCount(text).result;
}

export function sanitizeCatalogTextDetailed(text: string): {
  text: string;
  filteredClauses: number;
} {
  const { result, filtered } = sanitizeUntrustedTextWithCount(text);
  return {
    text: `<untrusted_catalog_text>${result}</untrusted_catalog_text>`,
    filteredClauses: filtered,
  };
}

export function sanitizeCatalogText(text: string): string {
  return sanitizeCatalogTextDetailed(text).text;
}
