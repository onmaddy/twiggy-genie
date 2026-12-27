import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { createGroupOrder } from "@/lib/commerce/groupOrders";

export const dynamic = "force-dynamic";

function buildShareUrl(req: Request, code: string): string {
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwardedHost) {
    return `${forwardedProto || "https"}://${forwardedHost}/group/${code}`;
  }
  try {
    return `${new URL(req.url).origin}/group/${code}`;
  } catch {
    return `/group/${code}`;
  }
}

export async function POST(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json(
      { error: "unauthorized", message: "Authentication required." },
      { status: 401 }
    );
  }

  let body: Record<string, unknown> = {};
  const rawText = await req.text();
  if (rawText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be valid JSON." },
        { status: 400 }
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: "invalid_body", message: "Request body must be a JSON object." },
        { status: 400 }
      );
    }
    body = parsed as Record<string, unknown>;
  }

  const result = await createGroupOrder(user, { restaurantId: body.restaurantId });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: result.status }
    );
  }

  return NextResponse.json({
    code: result.code,
    shareUrl: buildShareUrl(req, result.code),
    groupOrder: result.groupOrder,
  });
}
