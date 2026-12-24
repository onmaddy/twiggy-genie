"use client";

import * as React from "react";
import {
  Clock,
  MapPin,
  ReceiptText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
} from "lucide-react";
import { Button, Card, Pill } from "@/components/ui/primitives";
import { DishThumb } from "./DishThumb";
import { FssaiMark } from "./FssaiMark";
import { formatEta, inr } from "@/lib/utils";
import type { CartState } from "@/lib/client-types";

export function CartPanel({
  cart,
  onRefresh,
  onCheckout,
}: {
  cart: CartState | null;
  onRefresh: () => void;
  onCheckout?: () => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [bump, setBump] = React.useState(false);
  const prevCountRef = React.useRef(cart?.itemCount ?? 0);

  React.useEffect(() => {
    const count = cart?.itemCount ?? 0;
    if (count > prevCountRef.current) {
      prevCountRef.current = count;
      setBump(true);
      const timer = window.setTimeout(() => setBump(false), 360);
      return () => window.clearTimeout(timer);
    }
    prevCountRef.current = count;
  }, [cart?.itemCount]);

  async function refresh() {
    setBusy(true);
    try {
      await onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const hasUnsafeItem = cart?.items.some((item) => !item.isSafeForUser) ?? false;
  const restaurantClosed = cart?.restaurant?.isOpen === false;
  const canCheckout = Boolean(
    cart &&
      cart.items.length > 0 &&
      !hasUnsafeItem &&
      !restaurantClosed &&
      onCheckout
  );

  return (
    <Card className="flex h-full flex-col overflow-hidden shadow-[0_1px_2px_rgba(28,25,23,0.04),0_18px_44px_-32px_rgba(28,25,23,0.28)]">
      <div className="flex items-center gap-2.5 border-b border-[var(--color-border-subtle)] px-4 py-3">
        <span
          className={`flex h-7 w-7 items-center justify-center rounded-[9px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)] ${
            bump ? "cart-bump" : ""
          }`}
          aria-hidden="true"
        >
          <ShoppingBag size={14} />
        </span>
        <span className="font-display text-sm font-semibold tracking-tight text-[var(--color-text-primary)]">
          Live Cart
        </span>
        {cart && cart.itemCount > 0 && (
          <Pill
            className={`bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)] ${
              bump ? "cart-bump" : ""
            }`}
          >
            <span className="font-mono tabular-nums">{cart.itemCount}</span>
          </Pill>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={refresh}
          disabled={busy}
          aria-label="Refresh cart"
        >
          <RefreshCw size={14} className={busy ? "animate-spin motion-reduce:animate-none" : ""} />
        </Button>
      </div>

      {!cart || cart.items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--color-bg-subtle)] text-[var(--color-text-muted)]">
            <ShoppingBag size={20} aria-hidden="true" />
          </span>
          <p className="mt-3 text-sm font-semibold text-[var(--color-text-primary)]">
            Your cart is empty
          </p>
          <p className="mt-1 max-w-[26ch] text-xs leading-relaxed text-[var(--color-text-muted)]">
            Items verified by Genie appear here immediately with diet &amp; allergen checks.
          </p>
        </div>
      ) : (
        <>
          <div className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)]/60 px-4 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-display text-sm font-semibold text-[var(--color-text-primary)]">
                  {cart.restaurant?.name ?? "Restaurant"}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--color-text-muted)]">
                  {cart.restaurant?.cuisine && (
                    <span className="inline-flex items-center gap-1">
                      <MapPin size={11} aria-hidden="true" />
                      {cart.restaurant.cuisine}
                      {cart.restaurant.city ? ` · ${cart.restaurant.city}` : ""}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <Clock size={11} aria-hidden="true" />
                    ETA{" "}
                    <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                      {formatEta(cart.etaMinutes)}
                    </span>
                  </span>
                </p>
              </div>
              {cart.restaurant && (
                <Pill
                  className={
                    cart.restaurant.isOpen
                      ? "bg-[var(--color-veg-tint)] text-[var(--color-veg-green)]"
                      : "bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
                  }
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      cart.restaurant.isOpen
                        ? "bg-[var(--color-veg-green)]"
                        : "bg-[var(--color-guardrail-text)]"
                    }`}
                    aria-hidden="true"
                  />
                  {cart.restaurant.isOpen ? "Open" : "Closed"}
                </Pill>
              )}
            </div>
          </div>

          <div className="flex-1 divide-y divide-[var(--color-border-subtle)] overflow-y-auto px-4">
            {cart.items.map((item) => (
              <div key={item.cartItemId} className="flex items-start gap-3 py-3.5">
                <DishThumb
                  name={item.name}
                  className="h-14 w-14 border border-[var(--color-border-subtle)]"
                  iconSize={18}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-medium leading-snug text-[var(--color-text-primary)]">
                      {item.name}
                    </p>
                    <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--color-text-primary)]">
                      {inr(item.lineTotal)}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <FssaiMark vegType={item.vegType} jainFriendly={item.jainFriendly} />
                    <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-muted)]">
                      {item.quantity} × {inr(item.unitPrice)}
                    </span>
                    {item.spiceLevel > 0 && (
                      <span className="rounded-full bg-[var(--color-warn-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-warn-text)]">
                        Spice {item.spiceLevel}
                      </span>
                    )}
                  </div>
                  {item.isSafeForUser ? (
                    <p className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-veg-green)]">
                      <ShieldCheck size={12} aria-hidden="true" />
                      Matches your diet &amp; allergen profile
                    </p>
                  ) : (
                    <p className="mt-2 inline-flex items-start gap-1.5 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2 py-1.5 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]">
                      <ShieldAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                      Not compliant with your current profile — swap before ordering.
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3.5">
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--color-text-secondary)]">
                  Subtotal ({cart.itemCount} item{cart.itemCount === 1 ? "" : "s"})
                </dt>
                <dd className="font-mono text-lg font-semibold leading-none tabular-nums text-[var(--color-text-primary)]">
                  {inr(cart.totalAmount)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--color-text-secondary)]">Delivery &amp; taxes</dt>
                <dd className="text-[11px] text-[var(--color-text-muted)]">Confirmed at preview</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="inline-flex items-center gap-1 text-[var(--color-text-secondary)]">
                  <Clock size={11} aria-hidden="true" />
                  Estimated ETA
                </dt>
                <dd className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                  {formatEta(cart.etaMinutes)}
                </dd>
              </div>
            </dl>
            {cart.requiresHighValueConfirm && (
              <Pill className="mt-2.5 border border-[var(--color-warn-border)]/50 bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]">
                Above ₹2,000 — second confirmation required
              </Pill>
            )}
            <Button
              type="button"
              className="mt-3 w-full"
              onClick={() => onCheckout?.()}
              disabled={!canCheckout}
              aria-label="Preview order in chat"
            >
              <ReceiptText size={15} aria-hidden="true" />
              Preview order
            </Button>
            <p className="mt-1.5 text-center text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              {hasUnsafeItem
                ? "Swap unsafe items before previewing your order."
                : restaurantClosed
                ? "This restaurant is closed right now — ordering is disabled."
                : "Itemized totals, delivery address, and ETA are confirmed in chat before placing."}
            </p>
          </div>
        </>
      )}
    </Card>
  );
}
