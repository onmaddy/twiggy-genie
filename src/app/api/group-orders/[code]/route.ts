import { NextResponse } from "next/server";
import { getGroupOrderView } from "@/lib/commerce/groupOrders";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: Promise<{ code: string }> }
) {
  const { code } = await context.params;
  const result = await getGroupOrderView(code);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: result.status }
    );
  }
  return NextResponse.json(result.view, {
    headers: { "cache-control": "no-store" },
  });
}
