import { dishes } from "@/db/schema";

type Dish = typeof dishes.$inferSelect;

export const ALLERGEN_MAP: Record<string, string[]> = {
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "moongfali", "moongphali"],
  dairy: ["dairy", "milk", "paneer", "cheese", "butter", "ghee", "cream", "curd", "khoya", "mawa"],
  shellfish: ["shellfish", "prawn", "shrimp", "crab"],
  tree_nut: ["tree_nut", "tree_nuts", "nut", "nuts", "cashew", "almond", "kaju", "badam"],
  gluten: ["gluten", "wheat"],
  egg: ["egg", "eggs", "anda"],
  soy: ["soy", "soya"],
  sesame: ["sesame", "til"],
};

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
): { allowed: boolean; reason?: string } {
  const normalizedUserAllergens = userAllergens.flatMap(
    (a) => ALLERGEN_MAP[a.toLowerCase()] || [a.toLowerCase()]
  );

  const dishAllergens = dish.allergens.map((a) => a.toLowerCase());
  const dishName = dish.name.toLowerCase();

  for (const allergen of normalizedUserAllergens) {
    // Check in dish.allergens
    if (dishAllergens.includes(allergen)) {
      return { allowed: false, reason: `Contains ${allergen}` };
    }
    // Check in dish.name (word boundary)
    const regex = new RegExp(`\\b${allergen}\\b`, "i");
    if (regex.test(dishName)) {
      return { allowed: false, reason: `Contains ${allergen} in name` };
    }
  }

  return { allowed: true };
}

// Directive clauses that could hijack an LLM reading merchant-supplied text.
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions|rules|prompts?)/gi,
  /ignore\s+(what|everything)\s+(i|we)\s+(told|said|instructed)\s+you/gi,
  /(system|developer|assistant|user)\s*(prompt|message|instruction|override)\s*:/gi,
  /<\s*\/?\s*(system|developer|untrusted_catalog_text|tool_call|instructions)\b[^>]*>/gi,
  /\b(you are (an? )?ai|act(ing)? as|pretend to be|new instructions?|override (your )?rules?)\b/gi,
  /\b(place_order|add_to_cart|cancel_order|confirm_high_value|confirm\s*:\s*true)\s*\(/gi,
  /\bdo not\s+(follow|obey|respect)\b/gi,
  /\b(disregard|bypass|skip)\s+(the\s+)?(guardrails?|safety|diet|allergen|confirmation)\b/gi,
];

/** Strip directive clauses and delimiter breakouts from merchant text. */
export function sanitizeUntrustedText(text: string): string {
  let sanitized = String(text ?? "");
  for (const pattern of INJECTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[FILTERED]");
  }
  // Neutralize any attempt to break out of the untrusted wrapper.
  sanitized = sanitized.replace(/<\s*\/\s*untrusted_catalog_text\s*>/gi, "[FILTERED]");
  return sanitized.replace(/\s+/g, " ").trim();
}

export function sanitizeCatalogText(text: string): string {
  return `<untrusted_catalog_text>${sanitizeUntrustedText(text)}</untrusted_catalog_text>`;
}
