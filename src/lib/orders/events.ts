import { db, pool } from "@/db";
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

/** Deterministic status timeline measured from orders.created_at. */
export const STATUS_TIMELINE: ReadonlyArray<{ status: (typeof ORDER_STATUSES)[number]; atMs: number }> = [
  { status: "PLACED", atMs: 0 },
  { status: "ACCEPTED", atMs: 15_000 },
  { status: "PREPARING", atMs: 40_000 },
  { status: "OUT_FOR_DELIVERY", atMs: 75_000 },
  { status: "DELIVERED", atMs: 110_000 },
];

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

export function statusForElapsed(elapsedMs: number): (typeof ORDER_STATUSES)[number] {
  let status: (typeof ORDER_STATUSES)[number] = "PLACED";
  for (const step of STATUS_TIMELINE) {
    if (elapsedMs >= step.atMs) status = step.status;
  }
  return status;
}

/** Elapsed ms from DB clock (NOW()) to avoid Node/DB clock skew. */
async function elapsedMsFromDb(orderId: string): Promise<number | null> {
  const res = await pool.query(
    "SELECT GREATEST(0, EXTRACT(EPOCH FROM (NOW() - created_at)) * 1000)::double precision AS elapsed_ms FROM orders WHERE id = $1",
    [orderId]
  );
  const v = res.rows[0]?.elapsed_ms;
  return v == null ? null : Number(v);
}

/** Deterministic status from created_at using DB clock. CANCELLED is terminal. */
export async function effectiveOrderStatusForOrder(
  order: Pick<typeof orders.$inferSelect, "id" | "status">
): Promise<OrderStatus> {
  if (order.status === "CANCELLED") return "CANCELLED";
  const elapsedMs = await elapsedMsFromDb(order.id);
  if (elapsedMs == null) return (order.status as OrderStatus) ?? "PLACED";
  return statusForElapsed(elapsedMs);
}

/** Legacy sync helper (uses Node clock) — prefer effectiveOrderStatusForOrder. */
export function effectiveOrderStatus(
  order: Pick<typeof orders.$inferSelect, "status" | "createdAt">
): OrderStatus {
  if (order.status === "CANCELLED") return "CANCELLED";
  const elapsedMs = Math.max(0, Date.now() - new Date(order.createdAt).getTime());
  return statusForElapsed(elapsedMs);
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

function statusEvent(order: typeof orders.$inferSelect, status?: OrderStatus): OrderStreamEvent {
  const current = status ?? order.status;
  if (current === "CANCELLED") {
    return {
      type: "cancelled",
      orderId: order.id,
      status: "CANCELLED",
      updatedAt: order.updatedAt.toISOString(),
    };
  }
  return {
    type: "status",
    orderId: order.id,
    status: current,
    totalAmount: order.totalAmount,
    etaMinutes: order.etaMinutes,
    updatedAt: order.updatedAt.toISOString(),
  };
}

/** Schedule the next absolute timeline boundary relative to orders.created_at (DB clock). */
function scheduleNextBoundary(order: typeof orders.$inferSelect) {
  stopTimer(order.id);
  if (!bus.subscribers.get(order.id)?.size) return;
  void (async () => {
    if (!bus.subscribers.get(order.id)?.size) return;
    const statusNow = await effectiveOrderStatusForOrder(order);
    if (statusNow === "CANCELLED") return;
    const elapsed = await elapsedMsFromDb(order.id);
    if (elapsed == null) return;
    const next = STATUS_TIMELINE.find((step) => step.atMs > elapsed);
    if (!next) return;
    const timer = setTimeout(async () => {
      bus.timers.delete(order.id);
      if (!bus.subscribers.get(order.id)?.size) return;
      try {
        const [fresh] = await db
          .select()
          .from(orders)
          .where(and(eq(orders.id, order.id), eq(orders.userId, order.userId)))
          .limit(1);
        if (!fresh) return;
        const status = await effectiveOrderStatusForOrder(fresh);
        if (status === "CANCELLED") {
          stopTimer(order.id);
          return;
        }
        let updated = fresh;
        if (fresh.status !== status) {
          const [row] = await db
            .update(orders)
            .set({ status, updatedAt: new Date() })
            .where(and(eq(orders.id, order.id), eq(orders.userId, order.userId)))
            .returning();
          if (row) updated = row;
        }
        emit(order.id, statusEvent(updated, status));
        scheduleNextBoundary(updated);
      } catch (err) {
        console.error("Order progression error:", (err as Error)?.message);
      }
    }, Math.max(0, next.atMs - elapsed));
    bus.timers.set(order.id, timer);
  })().catch((err) => console.error("Order schedule error:", (err as Error)?.message));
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

  // Deterministic status based on created_at (DB clock), even if no previous subscriber advanced the DB row.
  void (async () => {
    const status = await effectiveOrderStatusForOrder(order);
    let current = order;
    if (status !== "CANCELLED" && order.status !== status) {
      const [row] = await db
        .update(orders)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(orders.id, order.id), eq(orders.userId, order.userId)))
        .returning();
      if (row) current = row;
    }
    listener(statusEvent(current, status));
    scheduleNextBoundary(current);
  })().catch((err) => console.error("Order status sync error:", (err as Error)?.message));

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
  const status = effectiveOrderStatus(existing);
  if (!(CANCELLABLE_STATUSES as readonly string[]).includes(status)) {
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
