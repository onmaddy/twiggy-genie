import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { cancelOrderForUser } from "@/lib/orders/events";
import { getIdempotencyKey, withIdempotency } from "@/lib/server/idempotency";

export const dynamic = "force-dynamic";

type CancelOutcome = { status: number; body: Record<string, unknown> };

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }

  const { id } = await context.params;
  const outcome = await withIdempotency<CancelOutcome>(
    `cancel:${user.id}`,
    getIdempotencyKey(req),
    async () => {
      const result = await cancelOrderForUser(id, user.id);
      if (!result.ok) {
        if (result.reason === "NOT_FOUND") {
          return {
            status: 404,
            body: { error: "not_found", message: "Order not found." },
          };
        }
        return {
          status: 409,
          body: {
            error: "CANNOT_CANCEL_IN_PROGRESS",
            message: "Order cannot be cancelled once it is in progress.",
          },
        };
      }
      return { status: 200, body: { order: result.order } };
    }
  );

  return NextResponse.json(outcome.body, { status: outcome.status });
}
