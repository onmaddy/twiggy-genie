"use client";

import * as React from "react";
import { RefreshCw, ShoppingBag } from "lucide-react";
import { Button, Card, Pill } from "@/components/ui/primitives";
import { FssaiMark } from "./FssaiMark";
import { formatEta, inr } from "@/lib/utils";
import type { CartState } from "@/lib/client-types";

export function CartPanel({ cart, onRefresh }: { cart: CartState | null; onRefresh: () => void }) {
  const [busy, setBusy] = React.useState(false);

  async function refresh() {
    setBusy(true);
    try {
      await onRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b border-[var(--color-border-subtle)] px-4 py-3">
        <ShoppingBag size={16} className="text-[var(--color-brand-primary)]" />
        <span className="font-display text-sm font-semibold text-[var(--color-text-primary)]">Live Cart</span>
        <Button variant="ghost" size="sm" className="ml-auto" onClick={refresh} disabled={busy} aria-label="Refresh cart">
          <RefreshCw size={14} className={busy ? "animate-spin motion-reduce:animate-none" : ""} />
        </Button>
      </div>

      {!cart || cart.items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-5 py-10 text-center">
          <p className="text-sm font-medium text-[var(--color-text-secondary)]">Your cart is empty</p>
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">
            Items added by Genie appear here immediately.
          </p>
        </div>
      ) : (
        <>
          <div className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)]/60 px-4 py-2.5">
            <p className="text-xs font-medium text-[var(--color-text-primary)]">
              {cart.restaurant?.name ?? "Restaurant"}
            </p>
            <p className="text-[11px] text-[var(--color-text-muted)]">
              ETA <span className="font-mono tabular-nums">{formatEta(cart.etaMinutes)}</span>
            </p>
          </div>

          <div className="flex-1 divide-y divide-[var(--color-border-subtle)] overflow-y-auto px-4">
            {cart.items.map((item) => (
              <div key={item.cartItemId} className="py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-[var(--color-text-primary)]">{item.name}</p>
                    <div className="mt-1 flex items-center gap-2">
                      <FssaiMark vegType={item.vegType} jainFriendly={item.jainFriendly} />
                      <span className="font-mono text-xs tabular-nums text-[var(--color-text-muted)]">
                        {item.quantity} × {inr(item.unitPrice)}
                      </span>
                    </div>
                  </div>
                  <span className="font-mono text-sm font-semibold tabular-nums text-[var(--color-text-primary)]">
                    {inr(item.lineTotal)}
                  </span>
                </div>
                {!item.isSafeForUser && (
                  <p className="mt-1.5 text-[11px] text-[var(--color-guardrail-text)]">
                    Not compliant with your current profile — remove or swap before ordering.
                  </p>
                )}
              </div>
            ))}
          </div>

          <div className="border-t border-[var(--color-border-subtle)] px-4 py-4">
            <div className="flex items-baseline justify-between">
              <span className="text-xs font-medium text-[var(--color-text-secondary)]">Subtotal</span>
              <span className="font-mono text-xl font-semibold tabular-nums text-[var(--color-text-primary)]">
                {inr(cart.totalAmount)}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Pill className="bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]">
                {cart.itemCount} item{cart.itemCount === 1 ? "" : "s"}
              </Pill>
              <Pill className="bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)]">
                ETA <span className="font-mono tabular-nums">{formatEta(cart.etaMinutes)}</span>
              </Pill>
              {cart.requiresHighValueConfirm && (
                <Pill className="bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]">
                  ₹2,000 confirm
                </Pill>
              )}
            </div>
          </div>
        </>
      )}
    </Card>
  );
}
