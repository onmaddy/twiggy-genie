import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createToken, publicUser, setAuthCookie } from "@/lib/auth";
import { canonicalCityName, cityCoords, normalizeAllergens, VALID_DIETS } from "@/lib/cities";
import { isValidEmail, normalizeEmail } from "@/lib/email";
import { getIdempotencyKey, withIdempotency } from "@/lib/server/idempotency";

export const dynamic = "force-dynamic";

type SignupOutcome = {
  status: number;
  body: { error?: string; message?: string; token?: string; user?: unknown };
};

export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json", message: "Request body must be valid JSON" }, { status: 400 });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return NextResponse.json(
      { error: "invalid_body", message: "Request body must be a JSON object." },
      { status: 400 }
    );
  }
  const body = raw as Record<string, unknown>;

  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  const name = typeof body.name === "string" ? body.name.trim() : null;
  const cityRaw = typeof body.city === "string" ? body.city.trim() : "";
  const address = typeof body.address === "string" ? body.address.trim() : null;
  const diet = typeof body.diet === "string" ? body.diet : "nonveg";
  const allergens = body.allergens === undefined ? [] : normalizeAllergens(body.allergens);
  const budgetRaw = body.default_budget ?? body.defaultBudget ?? 500;
  const defaultBudget =
    typeof budgetRaw === "number"
      ? budgetRaw
      : typeof budgetRaw === "string" && budgetRaw.trim() !== ""
      ? Number(budgetRaw)
      : NaN;

  const idempotencyKey = getIdempotencyKey(req);
  const outcome = await withIdempotency<SignupOutcome>(
    "auth:signup",
    idempotencyKey,
    async () => {
      if (!isValidEmail(email)) {
        return {
          status: 400,
          body: {
            error: "invalid_email",
            message: "Enter a valid email address, like you@example.com.",
          },
        };
      }
      if (password.length < 8) {
        return { status: 400, body: { error: "invalid_password", message: "Password must be at least 8 characters." } };
      }
      if (!cityRaw) {
        return { status: 400, body: { error: "invalid_city", message: "City is required." } };
      }
      if (!(VALID_DIETS as readonly string[]).includes(diet)) {
        return {
          status: 400,
          body: { error: "invalid_diet", message: `diet must be one of ${VALID_DIETS.join(", ")}` },
        };
      }
      if (allergens === null) {
        return {
          status: 400,
          body: {
            error: "invalid_allergens",
            message: "allergens must be an array of supported allergen names.",
          },
        };
      }
      if (!Number.isFinite(defaultBudget) || defaultBudget < 0 || defaultBudget > 100000) {
        return {
          status: 400,
          body: { error: "invalid_budget", message: "default_budget must be a non-negative number." },
        };
      }

      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (existing) {
        return {
          status: 409,
          body: { error: "email_exists", message: "An account with this email already exists." },
        };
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
      return { status: 201, body: { token, user: publicUser(user) } };
    }
  );

  if (outcome.status === 201 && typeof outcome.body.token === "string") {
    await setAuthCookie(outcome.body.token);
  }
  return NextResponse.json(outcome.body, { status: outcome.status });
}
