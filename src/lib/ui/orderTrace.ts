import type {
  CartState,
  ChatMessage,
  ChatToolTrace,
  OrderPreview,
  OrderPreviewItem,
  PlacedOrderReceipt,
} from "@/lib/client-types";
import { isExplicitHighValueConfirmation } from "@/lib/agent/orderFlow";

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" ? (value as Record<string, any>) : null;
}

function safeString(value: unknown, max = 160): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function safeNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mapItems(raw: unknown): OrderPreviewItem[] {
  if (!Array.isArray(raw)) return [];
  const items: OrderPreviewItem[] = [];
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item) continue;
    const name = safeString(item.name, 120);
    if (!name) continue;
    const quantity = Math.max(1, Math.round(safeNumber(item.quantity) || 1));
    const unitPrice = Math.max(0, safeNumber(item.unitPrice));
    items.push({
      dishId: safeString(item.dishId, 16),
      name,
      quantity,
      unitPrice,
      lineTotal: Math.max(0, safeNumber(item.lineTotal) || unitPrice * quantity),
      ...(typeof item.vegType === "string" ? { vegType: item.vegType } : {}),
      ...(typeof item.jainFriendly === "boolean" ? { jainFriendly: item.jainFriendly } : {}),
      ...(Array.isArray(item.allergens)
        ? {
            allergens: item.allergens.filter(
              (a: unknown): a is string => typeof a === "string" && a.trim().length > 0
            ),
          }
        : {}),
      ...(Number.isFinite(Number(item.spiceLevel)) && Number(item.spiceLevel) > 0
        ? { spiceLevel: Math.round(Number(item.spiceLevel)) }
        : {}),
    });
  }
  return items;
}

/** Extract a verified order preview snapshot from a successful preview_order trace. */
export function previewFromTrace(trace: ChatToolTrace): OrderPreview | null {
  if (trace.name !== "preview_order" || trace.isError) return null;
  const result = asRecord(trace.result);
  if (!result || result.ok === false) return null;
  const confirmationId = safeString(
    result.confirmation_id ?? result.confirmationId,
    80
  ).trim();
  if (!confirmationId) return null;
  const rawExpiry = result.expiresAt ?? result.expires_at;
  const receivedAt = new Date();
  const expiresAt =
    typeof rawExpiry === "string" && !Number.isNaN(Date.parse(rawExpiry))
      ? rawExpiry
      : new Date(receivedAt.getTime() + 5 * 60_000).toISOString();
  const totalAmount = Math.max(0, safeNumber(result.totalAmount));
  const items = mapItems(result.items);
  const itemCount = Math.max(
    0,
    Math.round(safeNumber(result.itemCount) || items.reduce((sum, item) => sum + item.quantity, 0))
  );
  const rawRestaurant = asRecord(result.restaurant);
  const restaurant = rawRestaurant && typeof rawRestaurant.name === "string"
    ? {
        id: safeString(rawRestaurant.id, 16),
        name: safeString(rawRestaurant.name, 120),
        ...(typeof rawRestaurant.city === "string" ? { city: rawRestaurant.city } : {}),
        ...(typeof rawRestaurant.cuisine === "string" ? { cuisine: rawRestaurant.cuisine } : {}),
        ...(typeof rawRestaurant.isOpen === "boolean" ? { isOpen: rawRestaurant.isOpen } : {}),
      }
    : null;
  return {
    confirmationId,
    expiresAt,
    totalAmount,
    itemCount,
    etaMinutes: Math.max(0, Math.round(safeNumber(result.etaMinutes))),
    requiresHighValueConfirm:
      Boolean(result.requiresHighValueConfirm) || totalAmount > 2000,
    ...(typeof result.deliveryAddress === "string" && result.deliveryAddress
      ? { deliveryAddress: safeString(result.deliveryAddress, 200) }
      : {}),
    restaurant,
    items,
    receivedAt: receivedAt.toISOString(),
  };
}

/** Extract a clean order receipt from a successful place_order trace. */
export function receiptFromTrace(trace: ChatToolTrace): PlacedOrderReceipt | null {
  if (trace.name !== "place_order" || trace.isError) return null;
  const result = asRecord(trace.result);
  if (!result || result.ok === false) return null;
  const order = asRecord(result.order) ?? result;
  const orderId = safeString(order.id ?? result.orderId ?? result.id, 80).trim();
  if (!orderId) return null;
  const items = mapItems(order.items ?? result.items);
  const totalAmount = Math.max(0, safeNumber(order.totalAmount ?? result.totalAmount));
  const createdAtRaw = order.createdAt ?? result.createdAt;
  const createdAt =
    typeof createdAtRaw === "string" && !Number.isNaN(Date.parse(createdAtRaw))
      ? createdAtRaw
      : new Date().toISOString();
  return {
    orderId,
    ...(typeof order.restaurantId === "string" ? { restaurantId: order.restaurantId } : {}),
    ...(typeof order.restaurantName === "string" && order.restaurantName
      ? { restaurantName: safeString(order.restaurantName, 120) }
      : {}),
    ...(typeof order.status === "string" ? { status: order.status } : {}),
    totalAmount,
    ...(order.etaMinutes != null ? { etaMinutes: Math.max(0, Math.round(safeNumber(order.etaMinutes))) } : {}),
    createdAt,
    ...(typeof order.confirmationId === "string" ? { confirmationId: order.confirmationId } : {}),
    items,
  };
}

export function isPreviewActive(preview: OrderPreview | null | undefined): boolean {
  if (!preview) return false;
  const expires = Date.parse(preview.expiresAt);
  return Number.isFinite(expires) && expires > Date.now();
}

/**
 * A preview confirmation is bound to the exact cart hash server-side. Hide the
 * checkout state machine locally as soon as the cart changes so the footer
 * returns to "Preview order" until a fresh preview is requested.
 */
export function previewMatchesCart(
  preview: OrderPreview | null | undefined,
  cart: CartState | null | undefined
): boolean {
  if (!preview || !cart || cart.items.length === 0 || preview.items.length === 0) {
    return false;
  }
  if (cart.itemCount !== preview.itemCount) return false;
  if (Math.round(cart.totalAmount) !== Math.round(preview.totalAmount)) return false;
  if (cart.items.length !== preview.items.length) return false;
  const cartQtyByDish = new Map(cart.items.map((item) => [item.dishId, item.quantity]));
  for (const item of preview.items) {
    if (!item.dishId) return false;
    if (cartQtyByDish.get(item.dishId) !== item.quantity) return false;
  }
  return true;
}

// Only clear, explicit affirmative/confirmation phrases. Ambiguous words like
// "ok"/"sure" must never place an order on their own. Phrase-level commands
// ("place my order", "confirm order", "order it", high-value confirmations)
// always go to the server so the deterministic order-flow/preview firewall
// and cart-hashed guardrails handle them.
const CONFIRM_REPLY_RE =
  /^(?:(?:yes|yeah|yep|y|confirm|confirmed|go\s+ahead|proceed|haan|han)(?:[\s,.!-]+(?:yes|confirm|confirmed|please|now|ji|haan))*)[\s.!]*$/i;

/** True for explicit yes/confirm replies that should execute an active preview. */
export function isConfirmReplyText(text: string): boolean {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed.length > 80) return false;
  return CONFIRM_REPLY_RE.test(trimmed);
}

/** True only when the reply explicitly confirms a >₹2,000 / high-value total. */
export function isHighValueConfirmReplyText(text: string): boolean {
  return isExplicitHighValueConfirmation(text);
}

/** Build a UI-safe place_order trace from the deterministic confirm endpoint response. */
export function buildPlacedOrderTrace(
  payload: unknown,
  argsSummary = "place_order()",
  durationMs = 0
): ChatToolTrace | null {
  const body = asRecord(payload);
  const order = asRecord(body?.order);
  if (!order || typeof order.id !== "string" || !order.id) return null;
  const cleanOrder: Record<string, unknown> = {
    id: safeString(order.id, 80),
    confirmationId: safeString(order.confirmationId, 80),
    restaurantId: safeString(order.restaurantId, 16),
    restaurantName: safeString(order.restaurantName, 120),
    status: safeString(order.status, 30) || "PLACED",
    totalAmount: Math.max(0, safeNumber(order.totalAmount)),
    etaMinutes: Math.max(0, Math.round(safeNumber(order.etaMinutes))),
    createdAt: typeof order.createdAt === "string" ? order.createdAt : new Date().toISOString(),
    items: mapItems(order.items),
  };
  return {
    name: "place_order",
    argsSummary,
    result: { ok: true, order: cleanOrder },
    errorCode: null,
    isError: false,
    durationMs,
  };
}

export function buildPlaceOrderErrorTrace(
  errorCode: string,
  argsSummary = "place_order()",
  durationMs = 0
): ChatToolTrace {
  return {
    name: "place_order",
    argsSummary,
    result: { error: errorCode },
    errorCode,
    isError: true,
    durationMs,
  };
}

const STALE_ORDER_ERROR_CODES = new Set([
  "EMPTY_CART",
  "CART_HASH_MISMATCH",
  "CART_MODIFIED_AFTER_PREVIEW",
  "INVALID_CONFIRMATION",
  "CONFIRMATION_EXPIRED",
  "CONFIRMATION_ALREADY_USED",
]);

/** Resolve the currently active preview by scanning traces in order. */
export function latestPreviewFromMessages(messages: ChatMessage[]): OrderPreview | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const traces = messages[i].traces ?? [];
    for (let j = traces.length - 1; j >= 0; j--) {
      const trace = traces[j];
      if (trace.name === "preview_order") {
        // A failed preview attempt (e.g. EMPTY_CART) supersedes any older
        // preview snapshot so a stale preview banner is never left active.
        if (trace.isError) return null;
        return previewFromTrace(trace);
      }
      if (trace.name === "place_order") {
        // A failed placement caused by an empty/changed/expired cart means the
        // old preview snapshot is no longer valid — clear it instead of
        // showing a stale preview banner.
        if (trace.isError) {
          if (trace.errorCode && STALE_ORDER_ERROR_CODES.has(trace.errorCode)) return null;
          continue;
        }
        return null;
      }
      if (trace.isError) continue;
      if (trace.name === "add_to_cart" || trace.name === "cancel_order") return null;
    }
  }
  return null;
}

const ZERO_RESULT_TEXT_RE =
  /\b(?:no\s+(?:safe\s+|open\s+|matching\s+|compliant\s+)?(?:restaurants?|dishes?|options?|matches?|results?)|couldn['’]?t\s+find\s+(?:a|any)\b|nothing\s+(?:safe\s+|open\s+)?(?:matches|fits|available)|zero\s+results?)\b/i;

/** True when the completed assistant turn returned no usable restaurant/dish matches. */
export function isZeroResultMessage(message: ChatMessage): boolean {
  if (message.role !== "assistant" || !message.content.trim()) return false;
  if (message.status === "streaming" || message.status === "error" || message.status === "interrupted") {
    return false;
  }
  const traces = message.traces ?? [];
  // Only actual search/menu outcomes count: recovery chips must never appear
  // on state-changing turns, receipts, errors, or successful results.
  let lastOutcome: "zero" | "ok" | null = null;
  let sawStateChange = false;
  let sawErrorTrace = false;
  for (const trace of traces) {
    if (trace.isError) {
      sawErrorTrace = true;
      continue;
    }
    if (
      trace.name === "add_to_cart" ||
      trace.name === "preview_order" ||
      trace.name === "place_order" ||
      trace.name === "cancel_order"
    ) {
      sawStateChange = true;
      continue;
    }
    const result = asRecord(trace.result);
    if (!result) continue;
    if (trace.name === "search_restaurants") {
      lastOutcome = Number(result.count) > 0 ? "ok" : "zero";
    } else if (trace.name === "get_menu") {
      const hasRecs = (trace.recommendations?.length ?? 0) > 0;
      lastOutcome = Number(result.safeDishCount) === 0 && !hasRecs ? "zero" : "ok";
    }
  }
  if (sawStateChange) return false;
  if (lastOutcome === "zero") return true;
  if (lastOutcome === "ok" || sawErrorTrace) return false;
  // Traces exist but no search/menu outcome (e.g. cart-only turn): no chips.
  if (traces.length > 0) return false;
  // Legacy/untraced assistant reply fallback.
  return ZERO_RESULT_TEXT_RE.test(message.content);
}

/** True when any search/menu trace in the message had an explicit zero count. */
export function messageShowsZeroResults(message: ChatMessage): boolean {
  return isZeroResultMessage(message);
}
