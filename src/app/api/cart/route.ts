import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { getCartPayload } from "@/lib/commerce/cartView";
import {
  addToCartOnceTool,
  removeCartItemTool,
  setCartItemQuantityTool,
} from "@/lib/commerce/service";
import { getIdempotencyKey, withIdempotency } from "@/lib/server/idempotency";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }
  const payload = await getCartPayload(user);
  return NextResponse.json(payload);
}

type CartActionResult = { status: number; body: unknown };

async function runCartAction(
  user: NonNullable<Awaited<ReturnType<typeof getAuthUser>>>,
  body: Record<string, unknown>
): Promise<CartActionResult> {
  const action = typeof body.action === "string" ? body.action : "";
  let response: { isError?: boolean; content: Array<{ type: "text"; text: string }> };

  if (action === "add") {
    response = await addToCartOnceTool(user, { dishId: body.dishId });
  } else if (action === "set_quantity") {
    response = await setCartItemQuantityTool(user, {
      dishId: body.dishId,
      quantity: body.quantity,
    });
  } else if (action === "remove") {
    response = await removeCartItemTool(user, { dishId: body.dishId });
  } else {
    return {
      status: 400,
      body: { error: "INVALID_ACTION", message: "action must be add, set_quantity, or remove." },
    };
  }

  const text = response.content[0]?.text ?? "{}";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { error: "CART_ERROR", message: "Unexpected cart response." };
  }
  if (response.isError) {
    const code =
      parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : "CART_REJECTED";
    const status = code === "INVALID_ARGS" || code === "INVALID_QUANTITY" ? 400 : 409;
    return { status, body: parsed };
  }
  return { status: 200, body: parsed };
}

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

  const idempotencyKey = getIdempotencyKey(req);
  try {
    const result = await withIdempotency(`cart:${user.id}`, idempotencyKey, () =>
      runCartAction(user, body)
    );
    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    console.warn("[cart] mutation failed:", err instanceof Error ? err.message : "unknown");
    return NextResponse.json(
      { error: "CART_UNAVAILABLE", message: "Could not update your cart right now. Please try again." },
      { status: 503 }
    );
  }
}
