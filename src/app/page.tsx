"use client";

import * as React from "react";
import { UserRound, ShoppingBag } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { AuthScreen } from "@/components/genie/AuthScreen";
import { ProfileDrawer } from "@/components/genie/ProfileDrawer";
import { ChatPanel } from "@/components/genie/ChatPanel";
import { CartPanel } from "@/components/genie/CartPanel";
import { OrderTracker } from "@/components/genie/OrderTracker";
import type { CartState, ChatMessage, ChatToolTrace, OrderRecord, UserProfile } from "@/lib/client-types";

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
  }

  async function onAuth(nextUser: UserProfile) {
    setUser(nextUser);
    setMessages([]);
    await Promise.all([refreshCart(), refreshOrders()]);
  }

  async function onLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    setProfileOpen(false);
    setUser(null);
    setCart(null);
    setOrders([]);
    setMessages([]);
  }

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center text-sm text-[var(--color-text-secondary)]">
        Loading Genie…
      </main>
    );
  }

  if (!user) return <AuthScreen onAuth={onAuth} />;

  const activeOrder = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 flex h-[56px] items-center gap-3 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 lg:px-6">
        <span className="font-display text-lg font-bold tracking-tight text-[var(--color-brand-primary)]">
          Twiggy Genie
        </span>
        <span className="hidden text-xs text-[var(--color-text-muted)] sm:inline">
          {user.city} · {user.diet} · {user.allergens.length ? user.allergens.join(", ") : "no allergens"}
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

      <div className="mx-auto grid w-full max-w-[1440px] flex-1 gap-4 p-4 lg:grid-cols-[minmax(0,680px)_360px] lg:justify-center lg:p-6 xl:grid-cols-[minmax(0,680px)_384px]">
        <main className="flex min-w-0 flex-col gap-4">
          {activeOrder && (
            <OrderTracker
              key={activeOrder.id}
              orderId={activeOrder.id}
              onCancelled={() => {
                void refreshOrders();
                void refreshCart();
              }}
            />
          )}
          <div className="min-h-[520px] flex-1">
            <ChatPanel
              messages={messages}
              setMessages={setMessages}
              streaming={streaming}
              setStreaming={setStreaming}
              onToolComplete={onToolComplete}
            />
          </div>
        </main>

        <aside className={`${cartOpen ? "block" : "hidden"} lg:block`}>
          <div className="h-full min-h-[520px]">
            <CartPanel cart={cart} onRefresh={refreshCart} />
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
