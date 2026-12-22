import { db } from "@/db";
import { restaurants, dishes, users } from "@/db/schema";
import { eq, and, lte, gte, ilike, or, sql } from "drizzle-orm";
import {
  checkDietCompliance,
  checkAllergenCompliance,
  sanitizeCatalogText,
} from "./guardrails";

type User = typeof users.$inferSelect;

export function calculateDistance(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
) {
  const R = 6371; // km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function calculateETA(distanceKm: number, prepMinutes: number) {
  const travelMinutes = Math.ceil(distanceKm * 4.5) + 5;
  return prepMinutes + travelMinutes;
}

export async function searchRestaurants(
  user: User,
  filters: {
    query?: string;
    cuisine?: string;
    maxPrice?: number;
    minRating?: number;
    maxEtaMinutes?: number;
    diet?: "veg" | "jain" | "eggetarian" | "nonveg";
    spiceLevel?: number;
    city?: string;
    openOnly?: boolean;
  }
) {
  const city = filters.city || user.city;
  let where = and(eq(restaurants.city, city));

  if (filters.openOnly) {
    where = and(where, eq(restaurants.isOpen, true));
  }
  if (filters.minRating) {
    where = and(where, gte(restaurants.rating, filters.minRating));
  }
  if (filters.cuisine) {
    where = and(where, ilike(restaurants.cuisine, `%${filters.cuisine}%`));
  }
  if (filters.query) {
    where = and(
      where,
      or(
        ilike(restaurants.name, `%${filters.query}%`),
        ilike(restaurants.cuisine, `%${filters.query}%`),
        ilike(restaurants.description, `%${filters.query}%`)
      )
    );
  }

  const results = await db.select().from(restaurants).where(where);

  return results
    .map((r) => {
      const distance = calculateDistance(user.lat, user.lng, r.lat, r.lng);
      // Rough ETA using average prep time (15 mins) if not looking at specific dish
      const eta = calculateETA(distance, 15);
      return {
        ...r,
        description: sanitizeCatalogText(r.description),
        distanceKm: Number(distance.toFixed(2)),
        etaMinutes: eta,
      };
    })
    .filter((r) => {
      if (filters.maxEtaMinutes && r.etaMinutes > filters.maxEtaMinutes)
        return false;
      return true;
    })
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

export async function getRestaurantMenu(
  user: User,
  restaurantId: string,
  filters: {
    diet?: "veg" | "jain" | "eggetarian" | "nonveg";
    spiceLevel?: number;
  }
) {
  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (!restaurant) throw new Error("RESTAURANT_NOT_FOUND");

  const menuDishes = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurantId, restaurantId));

  const distance = calculateDistance(
    user.lat,
    user.lng,
    restaurant.lat,
    restaurant.lng
  );

  const annotatedDishes = menuDishes.map((d) => {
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

  return {
    restaurant: {
      ...restaurant,
      description: sanitizeCatalogText(restaurant.description),
    },
    dishes: annotatedDishes.filter((d) => {
      if (filters.spiceLevel && d.spiceLevel > filters.spiceLevel) return false;
      if (filters.diet && filters.diet !== "nonveg") {
        const check = checkDietCompliance(filters.diet, d);
        if (!check.allowed) return false;
      }
      return true;
    }),
  };
}
