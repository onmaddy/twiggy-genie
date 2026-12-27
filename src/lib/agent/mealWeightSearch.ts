/**
 * Server-side retrieval for clarified meal-weight requests.
 *
 * Given the authenticated user, parsed constraints, and a light/heavy choice,
 * returns EVERY matching open-restaurant dish in the user's city — grouped by
 * canonical (restaurant, base dish) so duplicate variant rows don't render as
 * noisy duplicates, while every card carries a real representative dish id.
 *
 * Guardrails are enforced here with the same shared helpers used by
 * search_restaurants / get_menu / add_to_cart:
 *  - authenticated user's diet (never loosened by message wording),
 *  - optional explicit diet narrowing,
 *  - profile + message-requested allergens,
 *  - open restaurants only,
 *  - stated rupee budget cap.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { dishes, restaurants } from "@/db/schema";
import type { TGUser } from "@/lib/commerce/service";
import {
  checkAllergenCompliance,
  checkDietCompliance,
  sanitizeUntrustedText,
} from "@/lib/commerce/guardrails";
import { parseMenuDishName, normalizeMenuKey } from "@/lib/commerce/menuGrouping";
import { calculateDistance, calculateETA } from "@/lib/commerce/search";
import type { DishRecommendation } from "@/lib/client-types";
import {
  classifyMealWeight,
  type MealWeight,
  type MealWeightConstraints,
} from "./mealWeight";

export type MealWeightMatch = {
  recommendation: DishRecommendation;
  baseKey: string;
  baseName: string;
  variant: string;
  /** Number of real variant rows collapsed into this representative row. */
  duplicateCount: number;
  restaurantId: string;
  restaurantName: string;
};

export type MealWeightSearchResult = {
  matches: MealWeightMatch[];
  restaurantCount: number;
  uniqueDishNames: string[];
  maxPrice: number;
  weight: MealWeight;
  city: string;
};

type DishRow = typeof dishes.$inferSelect;
type RestaurantRow = typeof restaurants.$inferSelect;

function cleanLabel(value: unknown, maxChars = 120): string {
  if (typeof value !== "string") return "";
  const stripped = value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!stripped) return "";
  return sanitizeUntrustedText(stripped).slice(0, maxChars).trim();
}

function compareRepresentative(a: DishRow, b: DishRow): number {
  const aPrice = Number(a.price);
  const bPrice = Number(b.price);
  if (Number.isFinite(aPrice) && Number.isFinite(bPrice) && aPrice !== bPrice) {
    return aPrice - bPrice;
  }
  const aRating = Number(a.rating ?? 0);
  const bRating = Number(b.rating ?? 0);
  if (Number.isFinite(aRating) && Number.isFinite(bRating) && aRating !== bRating) {
    return bRating - aRating;
  }
  return String(a.id).localeCompare(String(b.id));
}

export async function findMealWeightDishes(
  user: TGUser,
  constraints: MealWeightConstraints,
  weight: MealWeight
): Promise<MealWeightSearchResult> {
  const rows = await db
    .select({ dish: dishes, restaurant: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(and(eq(restaurants.city, user.city), eq(restaurants.isOpen, true)));

  const combinedAllergens = Array.from(
    new Set([...(user.allergens ?? []), ...(constraints.avoidAllergens ?? [])])
  );

  type Group = {
    restaurant: RestaurantRow;
    baseKey: string;
    baseName: string;
    variant: string;
    rows: DishRow[];
  };
  const groups = new Map<string, Group>();

  for (const row of rows) {
    const dish = row.dish;
    const restaurant = row.restaurant;
    if (!dish || !restaurant) continue;
    if (!restaurant.isOpen) continue;
    if (restaurant.city !== user.city) continue;

    const price = Number(dish.price);
    if (!Number.isFinite(price) || price > constraints.maxPrice) continue;

    // Never loosen the authenticated user's diet; an explicit message diet can
    // only narrow the allowed set (e.g. a nonveg-profile user asking for veg).
    if (!checkDietCompliance(user.diet, dish).allowed) continue;
    if (
      constraints.requestedDiet &&
      !checkDietCompliance(constraints.requestedDiet, dish).allowed
    ) {
      continue;
    }
    if (!checkAllergenCompliance(combinedAllergens, dish).allowed) continue;
    if (classifyMealWeight(dish) !== weight) continue;

    const parsed = parseMenuDishName(dish.name);
    const baseName = cleanLabel(parsed.baseName || dish.name, 120);
    const baseKey = parsed.baseKey || normalizeMenuKey(dish.name);
    if (!baseName || !baseKey) continue;

    const key = `${restaurant.id}::${baseKey}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        restaurant,
        baseKey,
        baseName,
        variant: parsed.variant,
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push(dish);
  }

  const matches: MealWeightMatch[] = [];
  for (const group of groups.values()) {
    const sorted = group.rows.slice().sort(compareRepresentative);
    const rep = sorted[0];
    if (!rep) continue;
    const parsedRep = parseMenuDishName(rep.name);
    const restaurantName = cleanLabel(group.restaurant.name, 120) || group.restaurant.id;
    const distanceKm = calculateDistance(
      user.lat,
      user.lng,
      group.restaurant.lat,
      group.restaurant.lng
    );
    const etaMinutes = calculateETA(distanceKm, Number(rep.prepMinutes) || 0);
    const allergens = Array.isArray(rep.allergens)
      ? Array.from(
          new Set(
            rep.allergens
              .map((a) => (typeof a === "string" ? a.trim() : ""))
              .filter((a) => a.length > 0)
          )
        )
      : [];
    const recommendation: DishRecommendation = {
      id: rep.id,
      name: group.baseName,
      price: Number.isFinite(Number(rep.price)) ? Math.round(Number(rep.price)) : null,
      vegType: rep.vegType,
      jainFriendly: Boolean(rep.jainFriendly),
      spiceLevel: Number.isFinite(Number(rep.spiceLevel))
        ? Math.min(5, Math.round(Number(rep.spiceLevel)))
        : undefined,
      ...(allergens.length ? { allergens } : {}),
      ...(Number.isFinite(Number(rep.rating)) && Number(rep.rating) > 0
        ? { rating: Math.round(Number(rep.rating) * 10) / 10 }
        : {}),
      etaMinutes: Number.isFinite(etaMinutes) && etaMinutes > 0 ? Math.round(etaMinutes) : undefined,
      restaurantId: group.restaurant.id,
      restaurantName,
    };
    matches.push({
      recommendation,
      baseKey: group.baseKey,
      baseName: group.baseName,
      variant: parsedRep.variant || group.variant,
      duplicateCount: sorted.length,
      restaurantId: group.restaurant.id,
      restaurantName,
    });
  }

  matches.sort(
    (a, b) =>
      a.baseName.localeCompare(b.baseName) ||
      Number(a.recommendation.price ?? 0) - Number(b.recommendation.price ?? 0) ||
      a.restaurantName.localeCompare(b.restaurantName) ||
      String(a.recommendation.id).localeCompare(String(b.recommendation.id))
  );

  const uniqueDishNames = Array.from(new Set(matches.map((m) => m.baseName))).sort(
    (a, b) => a.localeCompare(b)
  );
  const restaurantCount = new Set(matches.map((m) => m.restaurantId)).size;

  return {
    matches,
    restaurantCount,
    uniqueDishNames,
    maxPrice: constraints.maxPrice,
    weight,
    city: user.city,
  };
}
