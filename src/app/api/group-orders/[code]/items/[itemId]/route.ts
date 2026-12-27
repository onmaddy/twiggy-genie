import { NextResponse } from "next/server";
import { removeGroupOrderItem } from "@/lib/commerce/groupOrders";

export const dynamic = "force-dynamic";

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ code: string; itemId: string }> }
) {
  const { code, itemId } = await context.params;
  const result = await removeGroupOrderItem(code, itemId);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, message: result.message },
      { status: result.status }
    );
  }

  return NextResponse.json({
    removed: true,
    itemId: result.removedItemId,
    ...result.view,
  });
}
