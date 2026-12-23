import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { cancelOrderForUser } from "@/lib/orders/events";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }

  const { id } = await context.params;
  const result = await cancelOrderForUser(id, user.id);
  if (!result.ok) {
    if (result.reason === "NOT_FOUND") {
      return NextResponse.json({ error: "not_found", message: "Order not found." }, { status: 404 });
    }
    return NextResponse.json(
      { error: "CANNOT_CANCEL_IN_PROGRESS", message: "Order cannot be cancelled once it is in progress." },
      { status: 409 }
    );
  }

  return NextResponse.json({ order: result.order });
}
