import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { commitOrderWithConfirmation } from "@/lib/commerce/confirmations";
import { getIdempotencyKey, withIdempotency } from "@/lib/server/idempotency";

export const dynamic = "force-dynamic";

type ConfirmOutcome = {
  status: number;
  body: Record<string, unknown>;
};

/**
 * Deterministic checkout endpoint for the web UI confirm state machine.
 * It calls the exact same `place_order` guardrail handler as /mcp
 * (single-use, cart-hashed confirmation_id, 5-minute expiry, >₹2,000
 * double-confirm, per-user isolation), never LLM prompts alone.
 */
export async function POST(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await req.json();
    body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return NextResponse.json(
      { error: "invalid_json", message: "Request body must be valid JSON." },
      { status: 400 }
    );
  }

  const confirmationId =
    typeof body.confirmation_id === "string"
      ? body.confirmation_id
      : typeof body.confirmationId === "string"
      ? body.confirmationId
      : "";
  const confirmHighValue = body.confirm_high_value === true || body.confirmHighValue === true;

  const idempotencyKey = getIdempotencyKey(req);
  try {
    const outcome = await withIdempotency<ConfirmOutcome>(
      `place-order:${user.id}`,
      idempotencyKey,
      async () => {
        const response = await commitOrderWithConfirmation(user, {
          confirmation_id: confirmationId,
          confirm_high_value: confirmHighValue,
        });
        let parsed: Record<string, unknown>;
        try {
          const rawText = response.content[0]?.text ?? "{}";
          const obj = JSON.parse(rawText);
          parsed = obj && typeof obj === "object" ? (obj as Record<string, unknown>) : {};
        } catch {
          parsed = { error: "ORDER_COMMIT_FAILED", message: "Could not place the order. Please try again." };
        }
        if ("isError" in response && response.isError) {
          const errorCode = typeof parsed.error === "string" ? parsed.error : "ORDER_REJECTED";
          return {
            status: 409,
            body: {
              error: errorCode,
              message:
                typeof parsed.message === "string" && parsed.message
                  ? parsed.message
                  : "That order could not be placed.",
            },
          };
        }
        return { status: 201, body: parsed };
      }
    );
    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    console.warn("[orders/confirm] failed:", err instanceof Error ? err.message : "unknown");
    return NextResponse.json(
      { error: "ORDER_UNAVAILABLE", message: "Could not place the order right now. Please try again." },
      { status: 503 }
    );
  }
}
