import { db } from "@/db";
import { orders } from "@/db/schema";
import { and, eq } from "drizzle-orm";

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;

export const CANCELLABLE_STATUSES = ["PLACED", "ACCEPTED"] as const;
export const STATUS_STEP_MS = 4500;

export type OrderStatus = (typeof ORDER_STATUSES)[number] | "CANCELLED";

export type OrderStreamEvent =
  | { type: "status"; orderId: string; status: OrderStatus; totalAmount: number; etaMinutes: number; updatedAt: string }
  | { type: "cancelled"; orderId: string; status: "CANCELLED"; updatedAt: string }
  | { type: "heartbeat"; at: string };

type Listener = (event: OrderStreamEvent) => void;

type BusState = {
  subscribers: Map<string, Set<Listener>>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
};

const g = globalThis as typeof globalThis & { __tgOrderBus?: BusState };
const bus: BusState = (g.__tgOrderBus ??= { subscribers: new Map(), timers: new Map() });

function emit(orderId: string, event: OrderStreamEvent) {
  const listeners = bus.subscribers.get(orderId);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Listener failed; drop on next cleanup.
    }
  }
}

/** Notify live SSE subscribers when an order is cancelled via any tool path. */
export function notifyOrderCancelled(order: typeof orders.$inferSelect) {
  stopTimer(order.id);
  emit(order.id, statusEvent(order));
}

function stopTimer(orderId: string) {
  const timer = bus.timers.get(orderId);
  if (timer) {
    clearTimeout(timer);
    bus.timers.delete(orderId);
  }
}

function nextStatus(status: OrderStatus): OrderStatus | null {
  if (status === "CANCELLED" || status === "DELIVERED") return null;
  const idx = ORDER_STATUSES.indexOf(status as (typeof ORDER_STATUSES)[number]);
  if (idx < 0 || idx >= ORDER_STATUSES.length - 1) return null;
  return ORDER_STATUSES[idx + 1];
}

function statusEvent(order: typeof orders.$inferSelect): OrderStreamEvent {
  return {
    type: "status",
    orderId: order.id,
    status: order.status,
    totalAmount: order.totalAmount,
    etaMinutes: order.etaMinutes,
    updatedAt: order.updatedAt.toISOString(),
  };
}

/** Advances a live order one status step at a time while there are subscribers. */
function scheduleProgression(orderId: string, userId: string) {
  stopTimer(orderId);
  if (!bus.subscribers.get(orderId)?.size) return;

  const timer = setTimeout(async () => {
    bus.timers.delete(orderId);
    if (!bus.subscribers.get(orderId)?.size) return;
    try {
      const [order] = await db
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
        .limit(1);
      if (!order) return;
      const upcoming = nextStatus(order.status);
      if (!upcoming) return;
      const [updated] = await db
        .update(orders)
        .set({ status: upcoming, updatedAt: new Date() })
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
        .returning();
      if (!updated) return;
      emit(orderId, statusEvent(updated));
      if (nextStatus(updated.status)) {
        scheduleProgression(orderId, userId);
      }
    } catch (err) {
      console.error("Order progression error:", err);
    }
  }, STATUS_STEP_MS);
  bus.timers.set(orderId, timer);
}

export function subscribeToOrder(
  order: typeof orders.$inferSelect,
  listener: Listener
): () => void {
  let set = bus.subscribers.get(order.id);
  if (!set) {
    set = new Set();
    bus.subscribers.set(order.id, set);
  }
  set.add(listener);

  // Send current status immediately upon subscription.
  listener(statusEvent(order));
  if (nextStatus(order.status)) {
    scheduleProgression(order.id, order.userId);
  }

  return () => {
    set?.delete(listener);
    if (!set?.size) {
      bus.subscribers.delete(order.id);
      stopTimer(order.id);
    }
  };
}

export type CancelResult =
  | { ok: true; order: typeof orders.$inferSelect }
  | { ok: false; reason: "NOT_FOUND" | "NOT_CANCELLABLE" };

/** Strictly user-scoped cancellation, allowed only in PLACED/ACCEPTED. */
export async function cancelOrderForUser(orderId: string, userId: string): Promise<CancelResult> {
  const [existing] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
    .limit(1);
  if (!existing) return { ok: false, reason: "NOT_FOUND" };
  if (!(CANCELLABLE_STATUSES as readonly string[]).includes(existing.status)) {
    return { ok: false, reason: "NOT_CANCELLABLE" };
  }

  const [updated] = await db
    .update(orders)
    .set({ status: "CANCELLED", updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
    .returning();

  stopTimer(orderId);
  emit(orderId, statusEvent(updated));
  return { ok: true, order: updated };
}
