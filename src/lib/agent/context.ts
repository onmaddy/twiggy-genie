import { db } from "@/db";
import { orders, orderConfirmations } from "@/db/schema";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { getCartPayload } from "@/lib/commerce/cartView";
import { computeCartHash } from "@/lib/commerce/confirmations";
import type { TGUser } from "@/lib/commerce/service";

function inr(value: number): string {
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
}

/** Compact, server-generated trusted state injected on every assistant turn. */
export async function buildAgentContext(user: TGUser): Promise<string> {
  const cart = await getCartPayload(user);

  const recentOrders = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.createdAt))
    .limit(5);

  const cartHash =
    cart.cart && cart.items.length
      ? computeCartHash(
          cart.cart.restaurantId,
          cart.items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
        )
      : null;

  const pending = cartHash
    ? await db
        .select({ confirmationId: orderConfirmations.confirmationId, expiresAt: orderConfirmations.expiresAt })
        .from(orderConfirmations)
        .where(
          and(
            eq(orderConfirmations.userId, user.id),
            eq(orderConfirmations.cartHash, cartHash),
            isNull(orderConfirmations.usedAt),
            gt(orderConfirmations.expiresAt, new Date())
          )
        )
        .orderBy(desc(orderConfirmations.createdAt))
        .limit(1)
    : [];

  const cartLines = cart.items.map(
    (i) => `  - ${i.name} [dish_id=${i.dishId}] qty=${i.quantity} × ${inr(i.unitPrice)} = ${inr(i.lineTotal)}`
  );

  const cartBlock = [
    "[CURRENT_CART_STATE]",
    `restaurant: ${cart.restaurant ? `${cart.restaurant.name} (${cart.restaurant.id})` : "none"}`,
    `items: ${cart.items.length ? "" : "empty"}`,
    ...cartLines,
    `subtotal: ${inr(cart.totalAmount)}`,
    `eta_minutes: ${cart.etaMinutes}`,
    `requires_high_value_confirm: ${cart.totalAmount > 2000}`,
    pending[0]
      ? `pending_confirmation_id: ${pending[0].confirmationId} (expires ${pending[0].expiresAt.toISOString()})`
      : "pending_confirmation_id: none",
    "[/CURRENT_CART_STATE]",
  ].join("\n");

  const historyLines = recentOrders.map((o) => {
    const items = Array.isArray(o.itemsSnapshot)
      ? (o.itemsSnapshot as Array<{ dishId?: string; name?: string; quantity?: number }>)
          .map((i) => `${i.name ?? i.dishId}×${i.quantity ?? 1}`)
          .join(", ")
      : "";
    return `  - order_id=${o.id} restaurant=${o.restaurantId} status=${o.status} total=${inr(o.totalAmount)} items=[${items}] at=${o.createdAt.toISOString()}`;
  });

  const historyBlock = [
    "[USER_ORDER_HISTORY]",
    ...(recentOrders.length ? historyLines : ["  none"]),
    "[/USER_ORDER_HISTORY]",
  ].join("\n");

  return `${cartBlock}\n\n${historyBlock}`;
}
