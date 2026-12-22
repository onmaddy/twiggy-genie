import { NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getAuthUser, publicUser } from "@/lib/auth";
import { canonicalCityName, cityCoords, normalizeAllergens, VALID_DIETS } from "@/lib/cities";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }
  return NextResponse.json({ user: publicUser(user) });
}

export async function PUT(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json", message: "Request body must be valid JSON" }, { status: 400 });
  }

  const updates: Partial<typeof users.$inferInsert> = {};

  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      return NextResponse.json({ error: "invalid_name", message: "name must be a string." }, { status: 400 });
    }
    updates.name = body.name.trim() || null;
  }
  if (body.address !== undefined) {
    if (typeof body.address !== "string") {
      return NextResponse.json({ error: "invalid_address", message: "address must be a string." }, { status: 400 });
    }
    updates.address = body.address.trim() || null;
  }
  if (body.city !== undefined) {
    if (typeof body.city !== "string" || !body.city.trim()) {
      return NextResponse.json({ error: "invalid_city", message: "city is required." }, { status: 400 });
    }
    const coords = cityCoords(body.city);
    updates.city = canonicalCityName(body.city);
    updates.lat = coords.lat;
    updates.lng = coords.lng;
  }
  // Allow explicit lat/lng override only when both are valid numbers.
  if (body.lat !== undefined || body.lng !== undefined) {
    const lat = body.lat === undefined ? user.lat : Number(body.lat);
    const lng = body.lng === undefined ? user.lng : Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return NextResponse.json({ error: "invalid_coordinates", message: "lat/lng are out of range." }, { status: 400 });
    }
    updates.lat = lat;
    updates.lng = lng;
  }
  if (body.diet !== undefined) {
    if (typeof body.diet !== "string" || !(VALID_DIETS as readonly string[]).includes(body.diet)) {
      return NextResponse.json({ error: "invalid_diet", message: `diet must be one of ${VALID_DIETS.join(", ")}` }, { status: 400 });
    }
    updates.diet = body.diet as any;
  }
  if (body.allergens !== undefined) {
    const allergens = normalizeAllergens(body.allergens);
    if (allergens === null) {
      return NextResponse.json({ error: "invalid_allergens", message: "allergens must be an array of supported allergen names." }, { status: 400 });
    }
    updates.allergens = allergens;
  }
  if (body.default_budget !== undefined || body.defaultBudget !== undefined) {
    const raw = body.default_budget ?? body.defaultBudget;
    const budget = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(budget) || budget < 0 || budget > 100000) {
      return NextResponse.json({ error: "invalid_budget", message: "default_budget must be a non-negative number." }, { status: 400 });
    }
    updates.defaultBudget = Math.floor(budget);
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: "no_changes", message: "No valid profile fields supplied." }, { status: 400 });
  }

  const [updated] = await db
    .update(users)
    .set(updates)
    .where(eq(users.id, user.id))
    .returning();

  return NextResponse.json({ user: publicUser(updated) });
}
