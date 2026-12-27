import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { mergeGroupOrder } from "@/lib/commerce/groupOrders";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  context: { params: Promise<{ code: string }> }
) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json(
      { error: "unauthorized", message: "Authentication required." },
      { status: 401 }
    );
  }

  const { code } = await context.params;
  const result = await mergeGroupOrder(code, user);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: result.status }
    );
  }

  return NextResponse.json({
    ...result.view,
    mergedItems: result.mergedItems,
    blockedItems: result.blockedItems,
    cart: result.cart,
  });
}
