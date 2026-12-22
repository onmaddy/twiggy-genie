import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { getCartPayload } from "@/lib/commerce/cartView";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }
  const payload = await getCartPayload(user);
  return NextResponse.json(payload);
}
