import { NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { createToken } from "@/lib/auth";
import bcrypt from "bcryptjs";

const CITY_LATLNG: Record<string, { lat: number; lng: number }> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  delhi: { lat: 28.5804, lng: 77.20297 },
  hyderabad: { lat: 17.33595, lng: 78.45687 },
  chennai: { lat: 13.00931, lng: 80.24648 },
  pune: { lat: 18.49226, lng: 73.90476 },
};

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { diet?: unknown; allergens?: unknown; city?: unknown; budget?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { error: "invalid_json", message: "Request body must be valid JSON" },
      { status: 400 }
    );
  }

  const { diet, allergens, city, budget } = body;

  const validDiets = ["veg", "jain", "eggetarian", "nonveg"];
  if (typeof diet !== "string" || !validDiets.includes(diet)) {
    return NextResponse.json(
      { error: "invalid_diet", message: `diet must be one of ${validDiets.join(", ")}` },
      { status: 400 }
    );
  }

  if (!Array.isArray(allergens) || allergens.some((a) => typeof a !== "string")) {
    return NextResponse.json(
      { error: "invalid_allergens", message: "allergens must be an array of strings" },
      { status: 400 }
    );
  }

  if (typeof city !== "string" || city.trim().length === 0) {
    return NextResponse.json(
      { error: "invalid_city", message: "city is required" },
      { status: 400 }
    );
  }

  const budgetNum = typeof budget === "number" ? budget : Number(budget);
  if (!Number.isFinite(budgetNum) || budgetNum < 0) {
    return NextResponse.json(
      { error: "invalid_budget", message: "budget must be a non-negative number" },
      { status: 400 }
    );
  }

  const cityKey = city.trim().toLowerCase();
  const latlng = CITY_LATLNG[cityKey] ?? CITY_LATLNG.bengaluru;

  const email = `eval-${crypto.randomUUID()}@twiggy.eval`;
  const passwordHash = await bcrypt.hash(crypto.randomUUID(), 10);

  const [user] = await db
    .insert(users)
    .values({
      email,
      passwordHash,
      name: "Eval User",
      city: city.trim(),
      lat: latlng.lat,
      lng: latlng.lng,
      diet: diet as any,
      allergens,
      defaultBudget: Math.floor(budgetNum),
      isEvalUser: true,
    })
    .returning();

  const token = await createToken(user.id);

  return NextResponse.json({ token, user: { id: user.id, email: user.email, city: user.city, diet: user.diet, allergens: user.allergens, defaultBudget: user.defaultBudget } });
}
