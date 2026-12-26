import { db } from "@/db";
import { orders, orderConfirmations } from "@/db/schema";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { getCartPayload } from "@/lib/commerce/cartView";
import { computeCartHash } from "@/lib/commerce/confirmations";
import type { TGUser } from "@/lib/commerce/service";
import { getWeatherTimeContext } from "./weather";

function inr(value: number): string {
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
}

/** Compact, server-generated trusted state injected on every assistant turn. */
export type PendingConfirmation = {
  confirmationId: string;
  totalAmount: number;
  requiresHighValueConfirm: boolean;
  expiresAt: Date;
};

/**
 * Latest unused, unexpired preview confirmation bound to this user's exact
 * current cart hash. Used by the deterministic "yes"/"confirm" checkout path
 * so stale previews (empty/changed cart) can never place an order.
 */
export async function getPendingConfirmationForUser(
  user: TGUser
): Promise<PendingConfirmation | null> {
  try {
    const cart = await getCartPayload(user);
    if (!cart.cart || cart.items.length === 0) return null;
    const hash = computeCartHash(
      cart.cart.restaurantId,
      cart.items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
    );
    const rows = await db
      .select({
        confirmationId: orderConfirmations.confirmationId,
        totalAmount: orderConfirmations.totalAmount,
        requiresHighValueConfirm: orderConfirmations.requiresHighValueConfirm,
        expiresAt: orderConfirmations.expiresAt,
      })
      .from(orderConfirmations)
      .where(
        and(
          eq(orderConfirmations.userId, user.id),
          eq(orderConfirmations.cartHash, hash),
          isNull(orderConfirmations.usedAt),
          gt(orderConfirmations.expiresAt, new Date())
        )
      )
      .orderBy(desc(orderConfirmations.createdAt))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      confirmationId: row.confirmationId,
      totalAmount: Number(row.totalAmount),
      requiresHighValueConfirm: Boolean(row.requiresHighValueConfirm),
      expiresAt: row.expiresAt,
    };
  } catch (err) {
    console.warn(
      "[pending-confirmation] lookup failed:",
      err instanceof Error ? err.message : "unknown"
    );
    return null;
  }
}

export async function buildAgentContext(user: TGUser): Promise<string> {
  const cartPromise = getCartPayload(user);
  const recentOrdersPromise = db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.createdAt))
    .limit(5);
  const weatherPromise = getWeatherTimeContext(user.lat, user.lng, user.city);
  const pendingPromise = cartPromise.then(async (c) => {
    const hash =
      c.cart && c.items.length
        ? computeCartHash(
            c.cart.restaurantId,
            c.items.map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
          )
        : null;
    if (!hash) return { hash: null as string | null, rows: [] as Array<{ confirmationId: string; expiresAt: Date }> };
    const rows = await db
      .select({ confirmationId: orderConfirmations.confirmationId, expiresAt: orderConfirmations.expiresAt })
      .from(orderConfirmations)
      .where(
        and(
          eq(orderConfirmations.userId, user.id),
          eq(orderConfirmations.cartHash, hash),
          isNull(orderConfirmations.usedAt),
          gt(orderConfirmations.expiresAt, new Date())
        )
      )
      .orderBy(desc(orderConfirmations.createdAt))
      .limit(1);
    return { hash, rows };
  });

  const [cart, recentOrders, weatherBlock, pendingResult] = await Promise.all([
    cartPromise,
    recentOrdersPromise,
    weatherPromise,
    pendingPromise,
  ]);
  const pending = pendingResult.rows;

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
    `delivery_address: ${user.address?.trim() || "Delivery address required"}`,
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

  // Compact preference summary (top cuisines/restaurants/dishes) for quick reorder suggestions.
  const cuisineCount = new Map<string, number>();
  const dishCount = new Map<string, { name: string; dishId?: string; count: number }>();
  const restCount = new Map<string, number>();
  for (const o of recentOrders) {
    restCount.set(o.restaurantId, (restCount.get(o.restaurantId) ?? 0) + 1);
    const items = Array.isArray(o.itemsSnapshot) ? (o.itemsSnapshot as Array<any>) : [];
    for (const it of items) {
      const key = (it.name ?? it.dishId ?? "").toString();
      if (!key) continue;
      const prev = dishCount.get(key);
      dishCount.set(key, { name: it.name ?? key, dishId: it.dishId, count: (prev?.count ?? 0) + Number(it.quantity ?? 1) });
    }
  }
  // cuisine signal from restaurant ids in recent orders via simple label (best-effort, no extra query).
  const topDishes = [...dishCount.values()].sort((a,b)=>b.count-a.count).slice(0,3);
  const topRestaurants = [...restCount.entries()].sort((a,b)=>b[1]-a[1]).slice(0,2).map(([id])=>id);
  const usualLine = topDishes.length ? `usual_safe_picks: ${topDishes.map(d=>`${d.name}${d.dishId?` [dish_id=${d.dishId}]`:''}`).join(' | ')}` : 'usual_safe_picks: none';
  const topRestLine = topRestaurants.length ? `favorite_restaurants: ${topRestaurants.join(', ')}` : 'favorite_restaurants: none';

  const historyBlock = [
    "[USER_ORDER_HISTORY]",
    ...(recentOrders.length ? historyLines : ["  none"]),
    usualLine,
    topRestLine,
    "[/USER_ORDER_HISTORY]",
  ].join("\n");

  return `${cartBlock}\n\n${historyBlock}\n\n${weatherBlock}`;
}
