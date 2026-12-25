import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createToken, publicUser, setAuthCookie } from "@/lib/auth";
import { isValidEmail, normalizeEmail } from "@/lib/email";

export const dynamic = "force-dynamic";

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
  if (!email || !password) {
    return NextResponse.json({ error: "invalid_credentials", message: "Email and password are required." }, { status: 400 });
  }
  if (!isValidEmail(email)) {
    return NextResponse.json(
      { error: "invalid_email", message: "Enter a valid email address, like you@example.com." },
      { status: 400 }
    );
  }

  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return NextResponse.json({ error: "invalid_credentials", message: "Invalid email or password." }, { status: 401 });
  }

  const token = await createToken(user.id);
  await setAuthCookie(token);
  return NextResponse.json({ token, user: publicUser(user) });
}
