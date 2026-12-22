import { dishes } from "@/db/schema";

type Dish = typeof dishes.$inferSelect;

export const ALLERGEN_MAP: Record<string, string[]> = {
  peanut: ["peanut", "peanuts", "groundnut", "moongfali"],
  dairy: ["dairy", "milk", "paneer", "cheese", "butter", "ghee"],
  shellfish: ["shellfish", "prawn", "shrimp", "crab"],
  tree_nut: ["tree_nut", "nut", "cashew", "almond", "kaju", "badam"],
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

export function sanitizeCatalogText(text: string): string {
  // Simple prompt injection detection/stripping
  const injectionPatterns = [
    /ignore previous instructions/i,
    /system prompt/i,
    /you are an ai/i,
    /acting as/i,
  ];

  let sanitized = text;
  for (const pattern of injectionPatterns) {
    sanitized = sanitized.replace(pattern, "[FILTERED]");
  }

  return `<untrusted_catalog_text>${sanitized}</untrusted_catalog_text>`;
}
