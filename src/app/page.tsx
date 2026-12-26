"use client";

import * as React from "react";
import {
  MapPin,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  UserRound,
  Wallet,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { AuthScreen } from "@/components/genie/AuthScreen";
import { ProfileDrawer } from "@/components/genie/ProfileDrawer";
import {
  ChatPanel,
  type ChatPanelHandle,
  type ReceiptDisplayMeta,
} from "@/components/genie/ChatPanel";
import { CartPanel, type CartMutationResult } from "@/components/genie/CartPanel";
import { OrderTracker } from "@/components/genie/OrderTracker";
import { formatEta, inr } from "@/lib/utils";
import { createIdempotencyKey, postWithIdempotency } from "@/lib/http-client";
import {
  DEFAULT_ORDER_PREFS,
  normalizeOrderPrefs,
  type OrderUiPrefs,
} from "@/lib/ui/orderPrefs";
import {
  buildPlaceOrderErrorTrace,
  buildPlacedOrderTrace,
  isHighValueConfirmReplyText,
  isPreviewActive,
  latestPreviewFromMessages,
  previewMatchesCart,
  receiptFromTrace,
} from "@/lib/ui/orderTrace";
import type {
  CartState,
  ChatMessage,
  ChatToolTrace,
  OrderCancelledInfo,
  OrderPreview,
  OrderRecord,
  UserProfile,
} from "@/lib/client-types";

const CART_REFRESH_TOOLS = new Set(["add_to_cart", "preview_order", "place_order", "cancel_order"]);
const ORDER_REFRESH_TOOLS = new Set(["place_order", "cancel_order"]);
const ACTIVE_ORDER_STATUSES = new Set(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY"]);
const ORDER_STATUS_LABELS: Record<string, string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "Out for delivery",
};
const SHEET_DISMISS_PX = 90;

function placedOrderIdFromTrace(trace: ChatToolTrace): string | null {
  const result = trace.result as Record<string, any> | null | undefined;
  const id = result?.order?.id ?? result?.orderId ?? result?.id;
  return typeof id === "string" && id ? id : null;
}

function placedOrderIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, any>;
  const id = body.order?.id ?? body.orderId ?? body.id;
  return typeof id === "string" && id ? id : null;
}
const HEADER_PILL_BASE =
  "inline-flex min-h-[36px] max-md:min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold shadow-[0_1px_1px_rgba(28,25,23,0.04)] transition-[border-color,background-color,color,box-shadow,transform] duration-150 ease-out hover:-translate-y-px hover:shadow-[0_5px_12px_-8px_rgba(28,25,23,0.35)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0";
const HEADER_PILL_NEUTRAL =
  "border-[var(--color-border-strong)]/75 bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-brand-primary)]/55 hover:bg-[var(--color-bg-accent-tint)] hover:text-[var(--color-brand-text)]";
const DIET_PILL: Record<string, string> = {
  veg: "border-[var(--color-veg-green)]/30 bg-[var(--color-veg-tint)] text-[var(--color-veg-green)] hover:border-[var(--color-veg-green)]/60",
  jain: "border-[var(--color-jain-teal)]/30 bg-[var(--color-jain-tint)] text-[var(--color-jain-teal)] hover:border-[var(--color-jain-teal)]/60",
  eggetarian:
    "border-[var(--color-egg-amber)]/30 bg-[var(--color-egg-tint)] text-[var(--color-egg-amber)] hover:border-[var(--color-egg-amber)]/60",
  nonveg:
    "border-[var(--color-nonveg-brown)]/30 bg-[var(--color-nonveg-tint)] text-[var(--color-nonveg-brown)] hover:border-[var(--color-nonveg-brown)]/60",
};

export default function Home() {
  const [user, setUser] = React.useState<UserProfile | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [profileOpen, setProfileOpen] = React.useState(false);
  const [cartOpen, setCartOpen] = React.useState(false);
  const [cart, setCart] = React.useState<CartState | null>(null);
  const [orders, setOrders] = React.useState<OrderRecord[]>([]);
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = React.useState(false);
  const [lastCancelledOrder, setLastCancelledOrder] = React.useState<OrderRecord | null>(null);
  const [confirming, setConfirming] = React.useState(false);
  const [confirmError, setConfirmError] = React.useState<string | null>(null);
  const [previewNow, setPreviewNow] = React.useState(() => Date.now());
  const [sheetDragY, setSheetDragY] = React.useState(0);
  const [sheetDragging, setSheetDragging] = React.useState(false);
  const [orderPrefs, setOrderPrefs] = React.useState<OrderUiPrefs>(DEFAULT_ORDER_PREFS);
  const [receiptMeta, setReceiptMeta] = React.useState<Record<string, ReceiptDisplayMeta>>({});
  const [liveOrderStatus, setLiveOrderStatus] = React.useState<{
    orderId: string;
    status: string;
    etaMinutes: number;
  } | null>(null);
  const cancelledConfirmationsRef = React.useRef<Set<string>>(new Set());
  const ordersRef = React.useRef<OrderRecord[]>([]);
  const userRef = React.useRef<UserProfile | null>(null);
  const orderPrefsRef = React.useRef<OrderUiPrefs>(DEFAULT_ORDER_PREFS);
  const trackerRef = React.useRef<HTMLDivElement | null>(null);
  const chatRef = React.useRef<ChatPanelHandle | null>(null);
  const activePreviewRef = React.useRef<OrderPreview | null>(null);
  const confirmingRef = React.useRef(false);
  const sheetDragRef = React.useRef({
    startY: 0,
    delta: 0,
    pointerId: -1,
    dragging: false,
  });

  React.useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  React.useEffect(() => {
    userRef.current = user;
  }, [user]);

  React.useEffect(() => {
    orderPrefsRef.current = orderPrefs;
  }, [orderPrefs]);

  const refreshProfile = React.useCallback(async (): Promise<UserProfile | null> => {
    try {
      const res = await fetch("/api/profile", { cache: "no-store" });
      if (!res.ok) return null;
      const data = (await res.json()) as { user?: UserProfile };
      if (!data?.user) return null;
      userRef.current = data.user;
      setUser(data.user);
      return data.user;
    } catch {
      return null;
    }
  }, []);

  const recordReceiptMeta = React.useCallback(
    (orderId: string | null, meta: ReceiptDisplayMeta) => {
      if (!orderId) return;
      setReceiptMeta((prev) => ({ ...prev, [orderId]: meta }));
    },
    []
  );

  const refreshCart = React.useCallback(async () => {
    try {
      const res = await fetch("/api/cart", { cache: "no-store" });
      if (res.ok) setCart((await res.json()) as CartState);
    } catch {
      // Keep last known cart.
    }
  }, []);

  const handleAddressSaved = React.useCallback(
    (address: string) => {
      const trimmed = address.trim();
      if (!trimmed) return;
      userRef.current = userRef.current
        ? { ...userRef.current, address: trimmed }
        : userRef.current;
      setUser((prev) => (prev ? { ...prev, address: trimmed } : prev));
      void refreshCart();
    },
    [refreshCart]
  );

  const refreshOrders = React.useCallback(async () => {
    try {
      const res = await fetch("/api/orders", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { orders: OrderRecord[] };
        setOrders(data.orders);
      }
    } catch {
      // Keep last known orders.
    }
  }, []);

  React.useEffect(() => {
    (async () => {
      try {
        const profile = await refreshProfile();
        if (profile) {
          await Promise.all([refreshCart(), refreshOrders()]);
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [refreshProfile, refreshCart, refreshOrders]);

  // Derive the live order preview from verified tool traces and keep it valid
  // only while it is unexpired and still matches the cart hash inputs.
  const pendingPreview = React.useMemo(() => latestPreviewFromMessages(messages), [messages]);

  React.useEffect(() => {
    setPreviewNow(Date.now());
    if (!pendingPreview) return;
    const timer = window.setInterval(() => setPreviewNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pendingPreview]);

  // A preview that still matches the current cart (kept for CartPanel's
  // expired-state notice), and the subset that is still live for one-tap
  // confirm, chat "yes", and the sticky mobile bar.
  const matchingPreview = React.useMemo<OrderPreview | null>(() => {
    if (!pendingPreview) return null;
    if (!previewMatchesCart(pendingPreview, cart)) return null;
    return pendingPreview;
  }, [pendingPreview, cart]);

  const activePreview = React.useMemo<OrderPreview | null>(() => {
    const preview = matchingPreview;
    if (!preview) return null;
    const expires = Date.parse(preview.expiresAt);
    if (!Number.isFinite(expires) || expires <= previewNow) return null;
    return preview;
  }, [matchingPreview, previewNow]);

  React.useEffect(() => {
    activePreviewRef.current = activePreview;
  }, [activePreview]);

  // Close the mobile cart sheet + release body scroll on desktop resize.
  React.useEffect(() => {
    if (!cartOpen) {
      setSheetDragY(0);
      setSheetDragging(false);
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCartOpen(false);
    };
    const mq = window.matchMedia("(min-width: 1024px)");
    const onBreakpoint = () => {
      if (mq.matches) setCartOpen(false);
    };
    if (mq.matches) setCartOpen(false);
    window.addEventListener("keydown", onKey);
    mq.addEventListener?.("change", onBreakpoint);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
      mq.removeEventListener?.("change", onBreakpoint);
    };
  }, [cartOpen]);

  const mutateCart = React.useCallback(
    async (
      action: "add" | "set_quantity" | "remove",
      dishId: string,
      quantity?: number
    ): Promise<CartMutationResult> => {
      try {
        const payload = {
          action,
          dishId,
          ...(quantity != null ? { quantity } : {}),
        };
        const { res } = await postWithIdempotency("/api/cart", payload, { scope: "cart" });
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        if (!res.ok) {
          return {
            ok: false,
            error:
              typeof data?.message === "string" && data.message
                ? data.message
                : "Could not update your cart.",
          };
        }
        if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
          setCart(data as CartState);
        } else {
          void refreshCart();
        }
        setConfirmError(null);
        return { ok: true };
      } catch {
        return { ok: false, error: "Network error while updating your cart. Please try again." };
      }
    },
    [refreshCart]
  );

  const addDish = React.useCallback(
    (dishId: string) => mutateCart("add", dishId),
    [mutateCart]
  );
  const setDishQuantity = React.useCallback(
    (dishId: string, quantity: number) => mutateCart("set_quantity", dishId, quantity),
    [mutateCart]
  );
  const removeDish = React.useCallback(
    (dishId: string) => mutateCart("remove", dishId),
    [mutateCart]
  );

  const appendOrderErrorMessage = React.useCallback(
    (userText: string | undefined, message: string, code: string, durationMs: number) => {
      const preview = activePreviewRef.current;
      const summary = preview
        ? `place_order(confirmation_id=${preview.confirmationId.slice(0, 8)}…)`
        : "place_order()";
      const errorTrace = buildPlaceOrderErrorTrace(code, summary, durationMs);
      const newMessages: ChatMessage[] = [];
      if (userText) {
        newMessages.push({ id: crypto.randomUUID(), role: "user", content: userText });
      }
      newMessages.push({
        id: crypto.randomUUID(),
        role: "assistant",
        content: message,
        traces: [errorTrace],
        status: "done",
      });
      setMessages((prev) => [...prev, ...newMessages]);
    },
    []
  );

  /**
   * Deterministic confirm step for the order-preview state machine. Sends the
   * single-use confirmation_id through the same place_order guardrails used by
   * /mcp, with a client Idempotency-Key and one Safari-safe retry.
   */
  const confirmPreview = React.useCallback(
    async (
      opts: { userText?: string; confirmHighValue?: boolean } = {}
    ): Promise<void> => {
      if (confirmingRef.current) return;
      const preview = activePreviewRef.current;
      if (!preview) {
        setConfirmError("Request a fresh preview before confirming your order.");
        return;
      }
      if (!isPreviewActive(preview)) {
        const message = "That preview expired. Refresh the preview for a new 5:00 hold.";
        setConfirmError(message);
        if (opts.userText) {
          appendOrderErrorMessage(opts.userText, message, "CONFIRMATION_EXPIRED", 0);
        }
        return;
      }

      // Web checkout gate: never confirm without a delivery address. Refresh
      // once in case the address was just collected in chat this turn.
      if (!userRef.current?.address?.trim()) {
        await refreshProfile();
      }
      if (!userRef.current?.address?.trim()) {
        const message =
          "Delivery address required. Add your delivery address in Live Cart before confirming your order.";
        setConfirmError(message);
        if (opts.userText) {
          appendOrderErrorMessage(opts.userText, message, "DELIVERY_ADDRESS_REQUIRED", 0);
        }
        return;
      }

      const prefsSnapshot = normalizeOrderPrefs(orderPrefsRef.current);
      const addressSnapshot = userRef.current?.address?.trim() || null;

      confirmingRef.current = true;
      setConfirming(true);
      setConfirmError(null);
      const startedAt = Date.now();
      const argsSummary = `place_order(confirmation_id=${preview.confirmationId.slice(0, 8)}…)`;
      try {
        const { res } = await postWithIdempotency(
          "/api/orders/confirm",
          {
            confirmation_id: preview.confirmationId,
            confirm_high_value: opts.confirmHighValue === true,
          },
          {
            scope: "place-order",
            idempotencyKey: createIdempotencyKey("place-order"),
          }
        );
        const data = await res
          .json()
          .catch(() => ({} as Record<string, unknown>));
        const durationMs = Date.now() - startedAt;

        if (!res.ok) {
          const message =
            typeof data?.message === "string" && data.message
              ? data.message
              : "Could not place the order.";
          const code = typeof data?.error === "string" ? data.error : "ORDER_REJECTED";
          setConfirmError(message);
          if (opts.userText) {
            appendOrderErrorMessage(opts.userText, message, code, durationMs);
          }
          return;
        }

        // Render the placed receipt strictly from the committed order response;
        // never fall back to preview totals/items for display.
        const trace = buildPlacedOrderTrace(data, argsSummary, durationMs);
        const receipt = trace ? receiptFromTrace(trace) : null;
        recordReceiptMeta(receipt?.orderId ?? placedOrderIdFromPayload(data), {
          prefs: prefsSnapshot,
          deliveryAddress: addressSnapshot,
        });
        const committedLines = receipt
          ? receipt.items.map(
              (item) =>
                `- ${item.quantity} × ${item.name} — ${inr(item.lineTotal)} (${inr(item.unitPrice)} each)`
            )
          : [];
        const assistantText = receipt
          ? `Order placed at ${receipt.restaurantName || "your restaurant"} — ${inr(receipt.totalAmount)}.${
              receipt.etaMinutes != null && receipt.etaMinutes > 0
                ? ` ETA ${formatEta(receipt.etaMinutes)}.`
                : ""
            } Order #${receipt.orderId.slice(0, 8)} confirmed.${
              committedLines.length ? `\n\n${committedLines.join("\n")}` : ""
            }`
          : "Order confirmed. Check Live Orders for the committed receipt.";
        const newMessages: ChatMessage[] = [];
        if (opts.userText) {
          newMessages.push({ id: crypto.randomUUID(), role: "user", content: opts.userText });
        }
        newMessages.push({
          id: crypto.randomUUID(),
          role: "assistant",
          content: assistantText,
          ...(trace && receipt ? { traces: [trace] } : {}),
          status: "done",
        });
        setMessages((prev) => [...prev, ...newMessages]);
        setConfirmError(null);
        setLastCancelledOrder(null);
        setCartOpen(false);
        await Promise.all([refreshCart(), refreshOrders()]);
      } catch {
        const message = "Network error while placing the order. Please try again.";
        setConfirmError(message);
        if (opts.userText) {
          appendOrderErrorMessage(
            opts.userText,
            message,
            "ORDER_NETWORK_ERROR",
            Date.now() - startedAt
          );
        }
      } finally {
        confirmingRef.current = false;
        setConfirming(false);
      }
    },
    [appendOrderErrorMessage, recordReceiptMeta, refreshCart, refreshOrders, refreshProfile]
  );

  const confirmFromChatReply = React.useCallback(
    (text: string) => {
      const preview = activePreviewRef.current;
      return confirmPreview({
        userText: text,
        confirmHighValue:
          Boolean(preview?.requiresHighValueConfirm) && isHighValueConfirmReplyText(text),
      });
    },
    [confirmPreview]
  );

  function onToolComplete(trace: ChatToolTrace) {
    if (CART_REFRESH_TOOLS.has(trace.name) && !trace.isError) void refreshCart();
    if (ORDER_REFRESH_TOOLS.has(trace.name) && !trace.isError) void refreshOrders();
    if (trace.name === "place_order" && !trace.isError) {
      setLastCancelledOrder(null);
      setConfirmError(null);
      // Snapshot the UI-only receipt echo + delivery address used for this
      // committed order. If chat just collected an address server-side,
      // refresh the profile and update the snapshot once it lands.
      const orderId = placedOrderIdFromTrace(trace);
      const prefsSnap = normalizeOrderPrefs(orderPrefsRef.current);
      const addressSnap = userRef.current?.address?.trim() || null;
      recordReceiptMeta(orderId, { prefs: prefsSnap, deliveryAddress: addressSnap });
      if (!addressSnap) {
        void refreshProfile().then((profile) => {
          const fresh = profile?.address?.trim();
          if (fresh) {
            recordReceiptMeta(orderId, { prefs: prefsSnap, deliveryAddress: fresh });
          }
        });
      }
    }
    if (trace.name === "preview_order" && !trace.isError) {
      setConfirmError(null);
      // Chat may have just persisted an address collected in conversation.
      if (!userRef.current?.address?.trim()) void refreshProfile();
    }
  }

  const handleOrderCancelled = React.useCallback(
    (info: OrderCancelledInfo) => {
      // Optimistically clear the active-order lock, then reconcile with the server.
      const existing = ordersRef.current.find((order) => order.id === info.orderId);
      const nowIso = new Date().toISOString();
      const cancelledSnapshot: OrderRecord = {
        id: info.orderId,
        restaurantId: existing?.restaurantId ?? "",
        status: "CANCELLED",
        totalAmount: info.totalAmount ?? existing?.totalAmount ?? 0,
        etaMinutes: info.etaMinutes ?? existing?.etaMinutes ?? 0,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: info.updatedAt ?? nowIso,
        itemsSnapshot: existing?.itemsSnapshot ?? [],
      };
      setLastCancelledOrder((prev) =>
        prev?.id === info.orderId ? prev : cancelledSnapshot
      );
      setOrders((prev) =>
        prev.map((order) =>
          order.id === info.orderId
            ? {
                ...order,
                status: "CANCELLED",
                updatedAt: info.updatedAt ?? order.updatedAt,
                ...(info.totalAmount != null ? { totalAmount: info.totalAmount } : {}),
                ...(info.etaMinutes != null ? { etaMinutes: info.etaMinutes } : {}),
              }
            : order
        )
      );
      if (!cancelledConfirmationsRef.current.has(info.orderId)) {
        cancelledConfirmationsRef.current.add(info.orderId);
        const shortId = info.orderId.slice(0, 8);
        const id = `cancel-confirm-${info.orderId}`;
        setMessages((prev) => {
          if (prev.some((m) => m.id === id)) return prev;
          return [
            ...prev,
            {
              id,
              role: "assistant",
              content: `Order #${shortId} has been cancelled. No active order remains on your account — start a new order whenever you're ready.`,
              status: "done",
            },
          ];
        });
      }
      void refreshOrders();
      void refreshCart();
    },
    [refreshCart, refreshOrders]
  );

  async function onAuth(nextUser: UserProfile) {
    setUser(nextUser);
    setMessages([]);
    setLastCancelledOrder(null);
    setCartOpen(false);
    setConfirmError(null);
    setConfirming(false);
    confirmingRef.current = false;
    cancelledConfirmationsRef.current.clear();
    await Promise.all([refreshCart(), refreshOrders()]);
  }

  async function onLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    setProfileOpen(false);
    setCartOpen(false);
    setUser(null);
    setCart(null);
    setOrders([]);
    setMessages([]);
    setLastCancelledOrder(null);
    setConfirmError(null);
    setConfirming(false);
    confirmingRef.current = false;
    cancelledConfirmationsRef.current.clear();
  }

  function handleSheetPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    sheetDragRef.current = {
      startY: event.clientY,
      delta: 0,
      pointerId: event.pointerId,
      dragging: true,
    };
    setSheetDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture may be unavailable.
    }
  }

  function handleSheetPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const state = sheetDragRef.current;
    if (!state.dragging || state.pointerId !== event.pointerId) return;
    state.delta = Math.max(0, event.clientY - state.startY);
    setSheetDragY(state.delta);
  }

  function handleSheetPointerEnd(event: React.PointerEvent<HTMLDivElement>) {
    const state = sheetDragRef.current;
    if (!state.dragging || state.pointerId !== event.pointerId) return;
    state.dragging = false;
    setSheetDragging(false);
    if (state.delta > SHEET_DISMISS_PX) setCartOpen(false);
    setSheetDragY(0);
  }

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[var(--color-bg-canvas)] p-4">
        <div
          className="w-full max-w-[420px] rounded-[18px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-6 shadow-[0_1px_2px_rgba(28,25,23,0.04),0_18px_40px_-30px_rgba(28,25,23,0.28)]"
          aria-live="polite"
          aria-busy="true"
        >
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-[var(--color-brand-primary)] text-white">
              <Sparkles size={16} aria-hidden="true" />
            </span>
            <div>
              <span className="block font-display text-base font-bold tracking-tight text-[var(--color-brand-primary)]">
                Twiggy Genie
              </span>
              <span className="block h-2 w-24 rounded-full bg-[var(--color-bg-subtle)] mt-1" />
            </div>
          </div>
          <p className="mt-5 text-xs font-medium text-[var(--color-text-muted)]">Loading Genie…</p>
          <div className="mt-3 space-y-2.5">
            <div className="h-2.5 w-4/5 rounded-full bg-[var(--color-bg-subtle)] animate-pulse motion-reduce:animate-none" />
            <div className="h-2.5 w-3/5 rounded-full bg-[var(--color-bg-subtle)] animate-pulse motion-reduce:animate-none" />
          </div>
        </div>
      </main>
    );
  }

  if (!user) return <AuthScreen onAuth={onAuth} />;

  const activeOrder = orders.find((o) => ACTIVE_ORDER_STATUSES.has(o.status));
  const displayedOrder = activeOrder ?? lastCancelledOrder;
  const headerOrder = activeOrder
    ? {
        ...activeOrder,
        status:
          liveOrderStatus?.orderId === activeOrder.id
            ? liveOrderStatus.status
            : activeOrder.status,
        etaMinutes:
          liveOrderStatus?.orderId === activeOrder.id
            ? liveOrderStatus.etaMinutes
            : activeOrder.etaMinutes,
      }
    : null;
  const liveHeaderOrder =
    headerOrder && ACTIVE_ORDER_STATUSES.has(headerOrder.status) ? headerOrder : null;

  function jumpToTracker() {
    const target = trackerRef.current;
    if (!target) return;
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    try {
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    } catch {
      // scrollIntoView unavailable.
    }
    try {
      target.focus({ preventScroll: true });
    } catch {
      // Focus may be unavailable.
    }
  }

  const renderCartPanel = () => (
    <CartPanel
      cart={cart}
      onRefresh={refreshCart}
      onCheckout={() => {
        chatRef.current?.sendMessage("Preview my order");
        setCartOpen(false);
      }}
      activePreview={matchingPreview}
      onSetQuantity={setDishQuantity}
      onRemoveItem={removeDish}
      onConfirmPreview={(opts) =>
        confirmPreview({ confirmHighValue: opts?.confirmHighValue })
      }
      confirming={confirming}
      confirmError={confirmError}
      userAddress={user.address}
      onAddressSaved={handleAddressSaved}
      orderPrefs={orderPrefs}
      onOrderPrefsChange={setOrderPrefs}
    />
  );

  return (
    <div className="flex min-h-screen flex-col bg-[var(--color-bg-canvas)] pb-[78px] lg:pb-0">
      <header className="sticky top-0 z-30 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] shadow-[0_1px_2px_rgba(28,25,23,0.04)]">
        <div className="mx-auto flex h-[56px] w-full max-w-[1440px] items-center gap-2.5 px-4 sm:gap-3 lg:px-6">
          <span className="flex shrink-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-brand-primary)] text-white shadow-[0_8px_18px_-10px_rgba(204,61,0,0.8)]"
              aria-hidden="true"
            >
              <Sparkles size={15} />
            </span>
            <span
              className={`font-display text-lg font-bold tracking-tight text-[var(--color-brand-primary)] ${
                liveHeaderOrder ? "max-sm:hidden" : ""
              }`}
            >
              Twiggy Genie
            </span>
          </span>
          <span className="ml-1 hidden items-center gap-1.5 md:flex">
            <button
              type="button"
              onClick={() => setProfileOpen(true)}
              title="Change city"
              aria-label={`City filter: ${user.city}. Edit preferences`}
              className={`${HEADER_PILL_BASE} ${HEADER_PILL_NEUTRAL}`}
            >
              <MapPin size={11} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
              {user.city}
            </button>
            <button
              type="button"
              onClick={() => setProfileOpen(true)}
              title="Change diet"
              aria-label={`Diet filter: ${user.diet}. Edit preferences`}
              className={`${HEADER_PILL_BASE} ${DIET_PILL[user.diet] ?? DIET_PILL.veg} capitalize`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
              {user.diet}
            </button>
            <button
              type="button"
              onClick={() => setProfileOpen(true)}
              title="Change budget"
              aria-label={`Budget filter: ${inr(user.defaultBudget)}. Edit preferences`}
              className={`${HEADER_PILL_BASE} ${HEADER_PILL_NEUTRAL}`}
            >
              <Wallet size={12} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
              Budget{" "}
              <span className="font-mono font-semibold tabular-nums text-[var(--color-text-primary)]">
                {inr(user.defaultBudget)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setProfileOpen(true)}
              title="Change allergens"
              aria-label={`Allergen filter: ${
                user.allergens.length ? user.allergens.join(", ") : "none"
              }. Edit preferences`}
              className={`${HEADER_PILL_BASE} ${HEADER_PILL_NEUTRAL} hidden lg:inline-flex`}
            >
              <ShieldCheck
                size={12}
                className="text-[var(--color-brand-primary)]"
                aria-hidden="true"
              />
              <span className="max-w-[180px] truncate">
                {user.allergens.length ? user.allergens.join(", ") : "No allergens"}
              </span>
            </button>
          </span>
          <div className="ml-auto flex items-center gap-2">
            {liveHeaderOrder && (
              <button
                type="button"
                onClick={jumpToTracker}
                title="Jump to live order tracker"
                aria-label={`Active order: ${
                  ORDER_STATUS_LABELS[liveHeaderOrder.status] ?? liveHeaderOrder.status
                }, ETA ${formatEta(liveHeaderOrder.etaMinutes)}. Jump to live order tracker`}
                className={`${HEADER_PILL_BASE} border-[var(--color-brand-primary)]/35 bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)] hover:border-[var(--color-brand-primary)]/70 hover:bg-[var(--color-bg-surface)]`}
              >
                <span
                  className="status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-brand-primary)]"
                  aria-hidden="true"
                />
                <span className="whitespace-nowrap">
                  {ORDER_STATUS_LABELS[liveHeaderOrder.status] ?? liveHeaderOrder.status}
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono tabular-nums">
                    {formatEta(liveHeaderOrder.etaMinutes)}
                  </span>
                </span>
              </button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="rounded-full"
              onClick={() => setProfileOpen(true)}
            >
              <UserRound size={14} />
              <span className="hidden sm:inline">Profile</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="rounded-full lg:hidden"
              onClick={() => setCartOpen(true)}
              aria-label="Open live cart"
            >
              <ShoppingBag size={14} />
              <span className="font-mono tabular-nums">{cart?.itemCount ?? 0}</span>
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-[1440px] flex-1 gap-4 p-3 sm:p-4 lg:grid-cols-[minmax(0,680px)_360px] lg:justify-center lg:gap-5 lg:p-6 xl:grid-cols-[minmax(0,680px)_384px]">
        <main className="flex min-w-0 flex-col gap-4">
          {displayedOrder && (
            <div
              ref={trackerRef}
              id="live-order-tracker"
              tabIndex={-1}
              className="scroll-mt-[72px] outline-none"
            >
              <OrderTracker
                key={displayedOrder.id}
                orderId={displayedOrder.id}
                createdAt={displayedOrder.createdAt}
                initialCancelled={displayedOrder.status === "CANCELLED"}
                onCancelled={handleOrderCancelled}
                onStatusChange={(next) =>
                  setLiveOrderStatus({
                    orderId: next.orderId,
                    status: next.status,
                    etaMinutes: next.etaMinutes,
                  })
                }
                onDismiss={
                  displayedOrder.status === "CANCELLED"
                    ? () => setLastCancelledOrder(null)
                    : undefined
                }
              />
            </div>
          )}
          <div className="min-h-[520px] flex-1">
            <ChatPanel
              ref={chatRef}
              messages={messages}
              setMessages={setMessages}
              streaming={streaming}
              setStreaming={setStreaming}
              onToolComplete={onToolComplete}
              onOrderCancelled={handleOrderCancelled}
              cart={cart}
              activePreview={activePreview}
              confirming={confirming}
              onAddDish={addDish}
              onSetQuantity={setDishQuantity}
              onRemoveItem={removeDish}
              onConfirmReply={confirmFromChatReply}
              orders={orders}
              deliveryAddress={user.address}
              orderPrefs={orderPrefs}
              receiptMeta={receiptMeta}
            />
          </div>
        </main>

        <aside className="hidden lg:block">
          <div className="sticky top-[72px] h-full min-h-[520px] max-h-[calc(100vh-88px)]">
            {renderCartPanel()}
          </div>
        </aside>
      </div>

      {/* Sticky mobile cart bar (below 1024px) */}
      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3 py-2.5 shadow-[0_-12px_32px_-24px_rgba(28,25,23,0.5)] lg:hidden">
        <div className="mx-auto flex max-w-[680px] items-center gap-3">
          <span
            className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
            aria-hidden="true"
          >
            <ShoppingBag size={17} />
            {(cart?.itemCount ?? 0) > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--color-brand-primary)] px-1 font-mono text-[10px] font-bold tabular-nums text-white">
                {cart?.itemCount ?? 0}
              </span>
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-[var(--color-text-primary)]">
              {cart?.restaurant?.name ?? "Live Cart"}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-[var(--color-text-muted)]">
              <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                {cart?.itemCount ?? 0} item{(cart?.itemCount ?? 0) === 1 ? "" : "s"}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono font-semibold tabular-nums text-[var(--color-text-primary)]">
                {inr(cart?.totalAmount ?? 0)}
              </span>
              {activePreview && (
                <span className="rounded-full bg-[var(--color-warn-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-warn-text)]">
                  Preview ready
                </span>
              )}
            </p>
          </div>
          <Button
            type="button"
            variant={activePreview ? "primary" : "outline"}
            size="sm"
            className="min-h-[44px] shrink-0 rounded-[10px] px-3.5 font-semibold"
            onClick={() => setCartOpen(true)}
            aria-label={
              activePreview
                ? `Review and confirm ${inr(activePreview.totalAmount)} in live cart`
                : "Open live cart"
            }
          >
            <ShoppingBag size={14} aria-hidden="true" />
            {activePreview ? `Confirm ${inr(activePreview.totalAmount)}` : "View cart"}
          </Button>
        </div>
      </div>

      {/* Draggable mobile cart drawer (below 1024px) */}
      {cartOpen && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Live Cart"
        >
          <div
            className="absolute inset-0 bg-[var(--color-text-primary)]/45"
            onClick={() => setCartOpen(false)}
            aria-hidden="true"
          />
          <div
            className={`relative z-10 flex max-h-[88vh] flex-col overflow-hidden rounded-t-[20px] border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] shadow-[0_-16px_44px_-24px_rgba(28,25,23,0.45)] ${
              sheetDragging ? "" : "transition-transform duration-200 ease-out motion-reduce:transition-none"
            }`}
            style={{ transform: `translateY(${sheetDragY}px)` }}
          >
            <div
              className="flex touch-none select-none items-center justify-between px-4 pb-1 pt-2"
              onPointerDown={handleSheetPointerDown}
              onPointerMove={handleSheetPointerMove}
              onPointerUp={handleSheetPointerEnd}
              onPointerCancel={handleSheetPointerEnd}
              role="presentation"
              aria-label="Drag down to close cart"
            >
              <span className="w-11" aria-hidden="true" />
              <span
                className="h-1.5 w-11 rounded-full bg-[var(--color-border-strong)]"
                aria-hidden="true"
              />
              <button
                type="button"
                onClick={() => setCartOpen(false)}
                onPointerDown={(event) => event.stopPropagation()}
                aria-label="Close cart drawer"
                className="inline-flex h-11 w-11 items-center justify-center rounded-full text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-subtle)] cursor-pointer"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden px-2 pb-3">
              {renderCartPanel()}
            </div>
          </div>
        </div>
      )}

      <ProfileDrawer
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        user={user}
        onUserChange={(next) => {
          userRef.current = next;
          setUser(next);
          void refreshCart();
        }}
        onLogout={onLogout}
      />
    </div>
  );
}
