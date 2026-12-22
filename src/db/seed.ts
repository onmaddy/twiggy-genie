import dotenv from "dotenv";
// Load the local env file (Neon credentials) BEFORE importing the DB client.
// ES module imports are hoisted, so a static `import { db }` would run before
// dotenv.config() and default the pool to localhost.
dotenv.config({ path: ".env.local" });

import { readFileSync } from "fs";
import { join } from "path";
import bcrypt from "bcryptjs";

async function loadDb() {
  const { db } = await import("./index");
  const { restaurants, dishes, users } = await import("./schema");
  return { db, restaurants, dishes, users };
}

async function main() {
  console.log("Seeding started...");
  const { db, restaurants, dishes, users } = await loadDb();

  // 1. Seed Restaurants
  const restaurantsData = JSON.parse(
    readFileSync(
      join(process.cwd(), "data/twiggy_genie_v1/restaurants.json"),
      "utf8"
    )
  );

  console.log(`Seeding ${restaurantsData.length} restaurants...`);
  for (const r of restaurantsData) {
    await db
      .insert(restaurants)
      .values({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      })
      .onConflictDoUpdate({
        target: restaurants.id,
        set: {
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          description: r.description,
          lat: r.lat,
          lng: r.lng,
          rating: r.rating,
          openHours: r.open_hours,
          isOpen: r.is_open,
          priceBand: r.price_band,
        },
      });
  }

  // 2. Seed Dishes
  const dishesData = JSON.parse(
    readFileSync(
      join(process.cwd(), "data/twiggy_genie_v1/dishes.json"),
      "utf8"
    )
  );

  console.log(`Seeding ${dishesData.length} dishes...`);
  // Insert in chunks to avoid large query issues if any, but onConflictDoUpdate per item is safer for idempotency
  for (const d of dishesData) {
    await db
      .insert(dishes)
      .values({
        id: d.id,
        restaurantId: d.restaurant_id,
        name: d.name,
        vegType: d.veg_type,
        jainFriendly: d.jain_friendly,
        spiceLevel: d.spice_level,
        allergens: d.allergens,
        price: d.price,
        prepMinutes: d.prep_minutes,
        rating: d.rating,
      })
      .onConflictDoUpdate({
        target: dishes.id,
        set: {
          restaurantId: d.restaurant_id,
          name: d.name,
          vegType: d.veg_type,
          jainFriendly: d.jain_friendly,
          spiceLevel: d.spice_level,
          allergens: d.allergens,
          price: d.price,
          prepMinutes: d.prep_minutes,
          rating: d.rating,
        },
      });
  }

  // 3. Seed Demo Users
  console.log("Seeding demo users...");
  const hashedPassword = await bcrypt.hash("demo1234", 10);

  const demoUsers = [
    {
      email: "priya@twiggy.demo",
      name: "Priya",
      city: "Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      diet: "veg" as const,
      allergens: ["peanut"],
      defaultBudget: 500,
    },
    {
      email: "aarav@twiggy.demo",
      name: "Aarav",
      city: "Mumbai",
      lat: 19.076,
      lng: 72.8777,
      diet: "jain" as const,
      allergens: ["dairy"],
      defaultBudget: 800,
    },
  ];

  for (const u of demoUsers) {
    await db
      .insert(users)
      .values({
        email: u.email,
        passwordHash: hashedPassword,
        name: u.name,
        city: u.city,
        lat: u.lat,
        lng: u.lng,
        diet: u.diet,
        allergens: u.allergens,
        defaultBudget: u.defaultBudget,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          name: u.name,
          city: u.city,
          lat: u.lat,
          lng: u.lng,
          diet: u.diet,
          allergens: u.allergens,
          defaultBudget: u.defaultBudget,
        },
      });
  }

  console.log("Seeding completed successfully.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Seeding failed:", err);
  process.exit(1);
});
