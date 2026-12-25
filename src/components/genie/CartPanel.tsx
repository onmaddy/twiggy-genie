"use client";

import * as React from "react";
import {
  Clock,
  Loader2,
  MapPin,
  Minus,
  Plus,
  ReceiptText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
} from "lucide-react";
import { Button, Card, Pill } from "@/components/ui/primitives";
import { DishThumb } from "./DishThumb";
import { FssaiMark } from "./FssaiMark";
import { formatCountdown, formatEta, inr } from "@/lib/utils";
import { formatAllergenLabel } from "@/lib/ui/dishMedia";
import type { CartState, OrderPreview } from "@/lib/client-types";

export type CartMutationResult = { ok: boolean; error?: string };

export function CartPanel({
  cart,
  onRefresh,
  onCheckout,
  activePreview = null,
  onSetQuantity,
  onRemoveItem,
  onConfirmPreview,
  confirming = false,
  confirmError = null,
}: {
  cart: CartState | null;
  onRefresh: () => void | Promise<void>;
  onCheckout?: () => void;
  activePreview?: OrderPreview | null;
  onSetQuantity?: (dishId: string, quantity: number) => Promise<CartMutationResult>;
  onRemoveItem?: (dishId: string) => Promise<CartMutationResult>;
  onConfirmPreview?: (opts?: { confirmHighValue?: boolean }) => Promise<void> | void;
  confirming?: boolean;
  confirmError?: string | null;
}) {
  const [busy, setBusy] = React.useState(false);
  const [bump, setBump] = React.useState(false);
  const [pendingItem, setPendingItem] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [highValueArmed, setHighValueArmed] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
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

  React.useEffect(() => {
    if (!activePreview) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activePreview]);

  const expiresMs = activePreview ? Date.parse(activePreview.expiresAt) : NaN;
  const remainingMs = Number.isFinite(expiresMs) ? expiresMs - now : 0;
  const previewActive = Boolean(activePreview && remainingMs > 0);
  const previewExpired = Boolean(activePreview && remainingMs <= 0);
  const previewTotal = activePreview?.totalAmount ?? 0;
  const displayTotal = previewActive ? previewTotal : cart?.totalAmount ?? 0;
  const highValue =
    Boolean(cart?.requiresHighValueConfirm) ||
    Boolean(activePreview?.requiresHighValueConfirm) ||
    displayTotal > 2000;

  React.useEffect(() => {
    setHighValueArmed(false);
  }, [activePreview?.confirmationId, cart?.totalAmount]);

  React.useEffect(() => {
    if (!previewActive) setHighValueArmed(false);
  }, [previewActive]);

  React.useEffect(() => {
    setActionError(null);
  }, [cart?.cart?.updatedAt]);

  async function refresh() {
    setBusy(true);
    try {
      await onRefresh();
    } finally {
      setBusy(false);
    }
  }

  async function updateQuantity(dishId: string, nextQty: number) {
    if (pendingItem || confirming) return;
    setActionError(null);
    setPendingItem(dishId);
    try {
      const result =
        nextQty <= 0
          ? await onRemoveItem?.(dishId)
          : await onSetQuantity?.(dishId, nextQty);
      if (result && !result.ok) {
        setActionError(result.error || "Could not update this item.");
      }
    } catch {
      setActionError("Could not update this item.");
    } finally {
      setPendingItem(null);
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
  const canConfirm = Boolean(
    previewActive &&
      activePreview &&
      !hasUnsafeItem &&
      !restaurantClosed &&
      !confirming &&
      onConfirmPreview
  );

  async function handleFooterCta() {
    if (previewActive) {
      if (!canConfirm) return;
      if (highValue && !highValueArmed) {
        setHighValueArmed(true);
        return;
      }
      await onConfirmPreview?.({ confirmHighValue: highValue && highValueArmed });
      return;
    }
    if (previewExpired || !activePreview) {
      if (!canCheckout) return;
      onCheckout?.();
    }
  }

  const ctaDisabled = previewActive
    ? !canConfirm
    : previewExpired
    ? !canCheckout || !onCheckout
    : !canCheckout;

  return (
    <Card className="flex h-full flex-col overflow-hidden border-[var(--color-border-subtle)] shadow-[0_1px_2px_rgba(28,25,23,0.04),0_18px_44px_-32px_rgba(28,25,23,0.28)]">
      <div className="flex items-center gap-2.5 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3">
        <span
          className={`flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)] ${
            bump ? "cart-bump" : ""
          }`}
          aria-hidden="true"
        >
          <ShoppingBag size={15} />
        </span>
        <div className="min-w-0">
          <p className="font-display text-sm font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
            Live Cart
          </p>
          <p className="truncate text-[10px] leading-tight text-[var(--color-text-muted)]">
            {cart?.restaurant?.name ?? "Checked before every order"}
          </p>
        </div>
        {cart && cart.itemCount > 0 && (
          <Pill
            className={`border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] text-[var(--color-text-secondary)] ${
              bump ? "cart-bump" : ""
            }`}
          >
            <span className="font-mono tabular-nums">{cart.itemCount}</span>
          </Pill>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto shrink-0 rounded-full"
          onClick={refresh}
          disabled={busy}
          aria-label="Refresh cart"
        >
          <RefreshCw size={14} className={busy ? "animate-spin motion-reduce:animate-none" : ""} />
        </Button>
      </div>

      {!cart || cart.items.length === 0 ? (
        <div className="flex flex-1 flex-col justify-center px-5 py-8">
          <span
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
            aria-hidden="true"
          >
            <ShoppingBag size={17} />
          </span>
          <p className="mt-3 font-display text-[15px] font-semibold tracking-tight text-[var(--color-text-primary)]">
            Your cart is empty
          </p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-muted)]">
            Tell Genie what you&apos;re craving. Fresh picks land here with live INR totals.
          </p>
          <ol className="mt-5 border-t border-[var(--color-border-subtle)]">
            {["Tell Genie what you crave", "Review totals & ETA", "Confirm once to place"].map(
              (step, i) => (
                <li
                  key={step}
                  className="flex items-baseline gap-3 border-b border-[var(--color-border-subtle)] py-2.5"
                >
                  <span className="w-5 shrink-0 font-mono text-[10px] font-semibold tabular-nums text-[var(--color-brand-text)]">
                    0{i + 1}
                  </span>
                  <span className="text-xs text-[var(--color-text-secondary)]">{step}</span>
                </li>
              )
            )}
          </ol>
          <p className="mt-3 text-[11px] text-[var(--color-text-muted)]">
            Totals stay editable until you confirm.
          </p>
        </div>
      ) : (
        <>
          <div className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-4 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-display text-sm font-semibold text-[var(--color-text-primary)]">
                  {cart.restaurant?.name ?? "Restaurant"}
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--color-text-muted)]">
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
                      ? "border border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)] text-[var(--color-veg-green)]"
                      : "border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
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

          <div className="thin-scrollbar flex-1 divide-y divide-[var(--color-border-subtle)] overflow-y-auto px-4">
            {cart.items.map((item) => {
              const itemPending = pendingItem === item.dishId;
              return (
                <div key={item.cartItemId} className="flex items-start gap-3 py-3.5">
                  <div className="w-[84px] shrink-0">
                    <DishThumb
                      name={item.name}
                      className="aspect-[4/3] w-full border border-[var(--color-border-subtle)]"
                      rounded="rounded-[10px]"
                      iconSize={18}
                      showCaption
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm font-semibold leading-snug text-[var(--color-text-primary)]">
                        {item.name}
                      </p>
                      <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--color-text-primary)]">
                        {inr(item.lineTotal)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
                      <FssaiMark vegType={item.vegType} jainFriendly={item.jainFriendly} />
                      {Array.isArray(item.allergens) &&
                        item.allergens.map((allergen) => (
                          <span
                            key={allergen}
                            className="rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-1.5 py-0 text-[10px] font-medium text-[var(--color-text-secondary)]"
                          >
                            Contains {formatAllergenLabel(allergen)}
                          </span>
                        ))}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-2">
                      <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] p-1">
                        <button
                          type="button"
                          onClick={() => void updateQuantity(item.dishId, item.quantity - 1)}
                          disabled={pendingItem !== null || confirming}
                          aria-label={
                            item.quantity > 1
                              ? `Decrease ${item.name} quantity`
                              : `Remove ${item.name} from cart`
                          }
                          className="inline-flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] cursor-pointer disabled:opacity-50 max-md:min-h-[44px] max-md:min-w-[44px]"
                        >
                          {itemPending ? (
                            <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                          ) : (
                            <Minus size={13} aria-hidden="true" />
                          )}
                        </button>
                        <span
                          className="min-w-[1.5rem] text-center font-mono text-xs font-semibold tabular-nums text-[var(--color-text-primary)]"
                          aria-live="polite"
                          aria-label={`${item.name} quantity ${item.quantity}`}
                        >
                          {item.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => void updateQuantity(item.dishId, item.quantity + 1)}
                          disabled={pendingItem !== null || confirming}
                          aria-label={`Increase ${item.name} quantity`}
                          className="inline-flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] cursor-pointer disabled:opacity-50 max-md:min-h-[44px] max-md:min-w-[44px]"
                        >
                          {itemPending ? (
                            <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                          ) : (
                            <Plus size={13} aria-hidden="true" />
                          )}
                        </button>
                      </div>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-muted)]">
                        × {inr(item.unitPrice)}
                      </span>
                      {item.spiceLevel > 0 && (
                        <span className="rounded-full bg-[var(--color-warn-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-warn-text)]">
                          Spice {item.spiceLevel}
                        </span>
                      )}
                    </div>
                    {item.isSafeForUser ? (
                      <p className="mt-2 inline-flex items-center gap-1 rounded-full bg-[var(--color-veg-tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--color-veg-green)]">
                        <ShieldCheck size={11} aria-hidden="true" />
                        Matches your diet &amp; allergen profile
                      </p>
                    ) : (
                      <p className="mt-2 inline-flex items-start gap-1.5 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2 py-1.5 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]">
                        <ShieldAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                        Not compliant with your current profile — remove it before ordering.
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3.5">
            {actionError && (
              <p
                role="alert"
                className="mb-2.5 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
              >
                {actionError}
              </p>
            )}
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-end justify-between gap-2">
                <dt className="pb-0.5 text-[var(--color-text-secondary)]">
                  Subtotal ({cart.itemCount} item{cart.itemCount === 1 ? "" : "s"})
                </dt>
                <dd className="font-mono text-[1.35rem] font-bold leading-none tabular-nums text-[var(--color-text-primary)]">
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

            {previewActive && (
              <div
                className="mt-3 flex items-center justify-between gap-2 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-2 text-[11px]"
                role="timer"
                aria-label={`Preview expires in ${formatCountdown(remainingMs)}`}
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-text-secondary)]">
                  <Clock size={12} aria-hidden="true" />
                  Preview hold
                </span>
                <span className="font-mono font-semibold tabular-nums text-[var(--color-brand-text)]">
                  Expires in {formatCountdown(remainingMs)}
                </span>
              </div>
            )}
            {previewExpired && (
              <div
                className="mt-3 flex items-center justify-between gap-2 rounded-[10px] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-2.5 py-2 text-[11px] text-[var(--color-warn-text)]"
                role="status"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Clock size={12} aria-hidden="true" />
                  Preview expired
                </span>
                <span>Refresh for a new 5:00 hold</span>
              </div>
            )}

            {highValue && (
              <div
                role="note"
                className="mt-3 rounded-[10px] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] p-3 text-[11px] leading-relaxed text-[var(--color-warn-text)]"
              >
                <p className="flex items-center gap-1.5 text-xs font-semibold">
                  <ShieldAlert size={13} aria-hidden="true" />
                  Above ₹2,000 — second confirmation required
                </p>
                <p className="mt-1">
                  Your total is{" "}
                  <span className="font-mono font-semibold tabular-nums">{inr(displayTotal)}</span>.
                  To prevent accidental high-value orders, you must confirm twice: tap{" "}
                  <strong>Confirm &amp; Place Order</strong> once to arm, then tap it again to
                  place the order.
                </p>
                {previewActive && highValueArmed && (
                  <p className="mt-1.5 font-semibold" role="status">
                    Second confirmation armed — tap &ldquo;Confirm &amp; Place Order&rdquo; again to
                    place {inr(displayTotal)}.
                  </p>
                )}
              </div>
            )}

            <Button
              type="button"
              className="mt-3 min-h-[48px] w-full rounded-[10px] text-sm font-semibold shadow-[0_12px_26px_-14px_rgba(204,61,0,0.7)] active:translate-y-0"
              onClick={() => void handleFooterCta()}
              disabled={ctaDisabled}
              aria-label={
                previewActive
                  ? `Confirm and place order for ${inr(previewTotal)}`
                  : previewExpired
                  ? "Refresh expired order preview"
                  : "Preview order in chat"
              }
            >
              {confirming && previewActive ? (
                <>
                  <Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  Placing order…
                </>
              ) : (
                <>
                  {previewActive ? (
                    <ShieldCheck size={15} aria-hidden="true" />
                  ) : (
                    <ReceiptText size={15} aria-hidden="true" />
                  )}
                  {previewActive
                    ? `Confirm & Place Order (${inr(previewTotal)})`
                    : previewExpired
                    ? "Refresh preview"
                    : "Preview order"}
                </>
              )}
            </Button>
            {confirmError && (
              <p
                role="alert"
                className="mt-2 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
              >
                {confirmError}
              </p>
            )}
            <p className="mt-1.5 text-center text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              {hasUnsafeItem
                ? "Remove unsafe items before previewing your order."
                : restaurantClosed
                ? "This restaurant is closed right now — ordering is disabled."
                : previewActive
                ? "Single-use confirmation is held for 5:00. Itemized totals, address, and ETA are shown in chat."
                : previewExpired
                ? "The 5:00 preview window expired — refresh the preview to confirm."
                : "Itemized totals, delivery address, and ETA are confirmed in chat before placing."}
            </p>
          </div>
        </>
      )}
    </Card>
  );
}
