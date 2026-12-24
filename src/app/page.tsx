"use client";

import * as React from "react";
import { ShieldCheck, ShoppingBag, Sparkles, UserRound, Wallet } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { AuthScreen } from "@/components/genie/AuthScreen";
import { ProfileDrawer } from "@/components/genie/ProfileDrawer";
import { ChatPanel, type ChatPanelHandle } from "@/components/genie/ChatPanel";
import { CartPanel } from "@/components/genie/CartPanel";
import { OrderTracker } from "@/components/genie/OrderTracker";
import { inr } from "@/lib/utils";
import type {
  CartState,
  ChatMessage,
  ChatToolTrace,
  OrderCancelledInfo,
  OrderRecord,
  UserProfile,
} from "@/lib/client-types";

const CART_REFRESH_TOOLS = new Set(["add_to_cart", "preview_order", "place_order", "cancel_order"]);
const ORDER_REFRESH_TOOLS = new Set(["place_order", "cancel_order"]);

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
  const cancelledConfirmationsRef = React.useRef<Set<string>>(new Set());
  const ordersRef = React.useRef<OrderRecord[]>([]);
  const chatRef = React.useRef<ChatPanelHandle | null>(null);

  React.useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  const refreshCart = React.useCallback(async () => {
    try {
      const res = await fetch("/api/cart", { cache: "no-store" });
      if (res.ok) setCart((await res.json()) as CartState);
    } catch {
      // Keep last known cart.
    }
  }, []);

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
        const res = await fetch("/api/profile", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          setUser(data.user as UserProfile);
          await Promise.all([refreshCart(), refreshOrders()]);
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [refreshCart, refreshOrders]);

  function onToolComplete(trace: ChatToolTrace) {
    if (CART_REFRESH_TOOLS.has(trace.name) && !trace.isError) void refreshCart();
    if (ORDER_REFRESH_TOOLS.has(trace.name) && !trace.isError) void refreshOrders();
    if (trace.name === "place_order" && !trace.isError) setLastCancelledOrder(null);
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
    cancelledConfirmationsRef.current.clear();
    await Promise.all([refreshCart(), refreshOrders()]);
  }

  async function onLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    setProfileOpen(false);
    setUser(null);
    setCart(null);
    setOrders([]);
    setMessages([]);
    setLastCancelledOrder(null);
    cancelledConfirmationsRef.current.clear();
  }

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center p-4">
        <div
          className="w-full max-w-[420px] rounded-[var(--radius-card)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-6 shadow-[0_1px_2px_rgba(28,25,23,0.04),0_14px_34px_-24px_rgba(28,25,23,0.22)]"
          aria-live="polite"
          aria-busy="true"
        >
          <div className="flex items-center gap-2.5">
            <span className="h-8 w-8 rounded-[10px] bg-[var(--color-bg-accent-tint)]" />
            <span className="h-4 w-28 rounded-full bg-[var(--color-bg-subtle)] animate-pulse motion-reduce:animate-none" />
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

  const activeOrder = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");
  const displayedOrder = activeOrder ?? lastCancelledOrder;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 flex h-[56px] items-center gap-3 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 shadow-[0_1px_2px_rgba(28,25,23,0.04)] lg:px-6">
        <span className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]">
            <Sparkles size={15} />
          </span>
          <span className="font-display text-lg font-bold tracking-tight text-[var(--color-brand-primary)]">
            Twiggy Genie
          </span>
        </span>
        <span className="hidden items-center gap-1.5 sm:flex">
          <span className="rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
            {user.city}
          </span>
          <span className="rounded-full border border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-veg-green)]">
            {user.diet}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
            <Wallet size={12} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
            Budget{" "}
            <span className="font-mono tabular-nums text-[var(--color-text-primary)]">
              {inr(user.defaultBudget)}
            </span>
          </span>
          <span className="hidden items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] md:inline-flex">
            <ShieldCheck size={12} className="text-[var(--color-brand-primary)]" />
            {user.allergens.length ? user.allergens.join(", ") : "no allergens"}
          </span>
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setProfileOpen(true)}>
            <UserRound size={14} />
            <span className="hidden sm:inline">Profile</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="lg:hidden"
            onClick={() => setCartOpen((v) => !v)}
            aria-label="Toggle cart"
          >
            <ShoppingBag size={14} />
            <span className="font-mono tabular-nums">{cart?.itemCount ?? 0}</span>
          </Button>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-[1440px] flex-1 gap-4 p-4 lg:grid-cols-[minmax(0,680px)_360px] lg:justify-center lg:gap-5 lg:p-6 xl:grid-cols-[minmax(0,680px)_384px]">
        <main className="flex min-w-0 flex-col gap-4">
          {displayedOrder && (
            <OrderTracker
              key={displayedOrder.id}
              orderId={displayedOrder.id}
              initialCancelled={displayedOrder.status === "CANCELLED"}
              onCancelled={handleOrderCancelled}
              onDismiss={
                displayedOrder.status === "CANCELLED"
                  ? () => setLastCancelledOrder(null)
                  : undefined
              }
            />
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
              profileAllergens={user.allergens}
            />
          </div>
        </main>

        <aside className={`${cartOpen ? "block" : "hidden"} lg:block`}>
          <div className="h-full min-h-[520px]">
            <CartPanel
              cart={cart}
              onRefresh={refreshCart}
              onCheckout={() => {
                chatRef.current?.sendMessage("Preview my order");
                setCartOpen(false);
              }}
            />
          </div>
        </aside>
      </div>

      <ProfileDrawer
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        user={user}
        onUserChange={(next) => {
          setUser(next);
          void refreshCart();
        }}
        onLogout={onLogout}
      />
    </div>
  );
}
