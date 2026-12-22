import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createToken, publicUser, setAuthCookie } from "@/lib/auth";
import { canonicalCityName, cityCoords, normalizeAllergens, VALID_DIETS } from "@/lib/cities";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json", message: "Request body must be valid JSON" }, { status: 400 });
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const name = typeof body.name === "string" ? body.name.trim() : null;
  const cityRaw = typeof body.city === "string" ? body.city.trim() : "";
  const address = typeof body.address === "string" ? body.address.trim() : null;
  const diet = typeof body.diet === "string" ? body.diet : "nonveg";
  const allergens = body.allergens === undefined ? [] : normalizeAllergens(body.allergens);
  const budgetRaw = body.default_budget ?? body.defaultBudget ?? 500;
  const defaultBudget = typeof budgetRaw === "number" ? budgetRaw : Number(budgetRaw);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: "invalid_email", message: "A valid email is required." }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json({ error: "invalid_password", message: "Password must be at least 8 characters." }, { status: 400 });
  }
  if (!cityRaw) {
    return NextResponse.json({ error: "invalid_city", message: "City is required." }, { status: 400 });
  }
  if (!(VALID_DIETS as readonly string[]).includes(diet)) {
    return NextResponse.json({ error: "invalid_diet", message: `diet must be one of ${VALID_DIETS.join(", ")}` }, { status: 400 });
  }
  if (allergens === null) {
    return NextResponse.json({ error: "invalid_allergens", message: "allergens must be an array of supported allergen names." }, { status: 400 });
  }
  if (!Number.isFinite(defaultBudget) || defaultBudget < 0 || defaultBudget > 100000) {
    return NextResponse.json({ error: "invalid_budget", message: "default_budget must be a non-negative number." }, { status: 400 });
  }

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (existing) {
    return NextResponse.json({ error: "email_exists", message: "An account with this email already exists." }, { status: 409 });
  }

  const coords = cityCoords(cityRaw);
  const passwordHash = await bcrypt.hash(password, 10);
  const [user] = await db
    .insert(users)
    .values({
      email,
      passwordHash,
      name: name || null,
      city: canonicalCityName(cityRaw),
      address,
      lat: coords.lat,
      lng: coords.lng,
      diet: diet as any,
      allergens,
      defaultBudget: Math.floor(defaultBudget),
      isEvalUser: false,
    })
    .returning();

  const token = await createToken(user.id);
  await setAuthCookie(token);

  return NextResponse.json({ token, user: publicUser(user) }, { status: 201 });
}
