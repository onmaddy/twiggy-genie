"use client";

import * as React from "react";
import {
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  MapPin,
  Minus,
  Pencil,
  Plus,
  ReceiptText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Truck,
  X,
} from "lucide-react";
import { Button, Card, Input, Label, Pill } from "@/components/ui/primitives";
import { DishThumb } from "./DishThumb";
import { FssaiMark } from "./FssaiMark";
import { GroupOrderHostPanel } from "./GroupOrderHostPanel";
import {
  AddressFields,
  DELIVERY_ADDRESS_REQUIRED,
  formatAddressDraft,
  parseAddress,
  validateAddressDraft,
  type AddressDraft,
} from "./AddressFields";
import { formatCountdown, formatEta, inr } from "@/lib/utils";
import { formatAllergenLabel } from "@/lib/ui/dishMedia";
import {
  FREE_DELIVERY_THRESHOLD,
  TIP_OPTIONS,
  normalizeOrderPrefs,
  type OrderUiPrefs,
} from "@/lib/ui/orderPrefs";
import type { CartState, OrderPreview } from "@/lib/client-types";

export type CartMutationResult = { ok: boolean; error?: string };

const ADDRESS_STORAGE_FALLBACK_RE =
  /address on file in your profile|^delivery address required$/i;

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
  userAddress = null,
  onAddressSaved,
  orderPrefs,
  onOrderPrefsChange,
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
  /** saved profile delivery address (single string formatted by AddressFields). */
  userAddress?: string | null;
  /** Called after PUT /api/profile succeeds with the clean formatted address. */
  onAddressSaved?: (address: string) => void | Promise<void>;
  /** UI-only prefs echoed on the receipt; never sent to backend or LLM. */
  orderPrefs?: OrderUiPrefs;
  onOrderPrefsChange?: (next: OrderUiPrefs) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [bump, setBump] = React.useState(false);
  const [pendingItem, setPendingItem] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [highValueArmed, setHighValueArmed] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
  const prevCountRef = React.useRef(cart?.itemCount ?? 0);

  // Local fallback keeps the panel usable even if a parent omits controlled prefs.
  const [localPrefs, setLocalPrefs] = React.useState<OrderUiPrefs>(() =>
    normalizeOrderPrefs(orderPrefs)
  );
  React.useEffect(() => {
    setLocalPrefs(normalizeOrderPrefs(orderPrefs));
  }, [orderPrefs]);
  const prefs = orderPrefs ? normalizeOrderPrefs(orderPrefs) : localPrefs;
  function updatePrefs(patch: Partial<OrderUiPrefs>) {
    const next = normalizeOrderPrefs({ ...prefs, ...patch });
    if (onOrderPrefsChange) onOrderPrefsChange(next);
    else setLocalPrefs(next);
  }

  // Address editor state.
  const baseId = `cart-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const propAddressValue = (userAddress ?? "").trim();
  const propAddressValid =
    Boolean(propAddressValue) && !ADDRESS_STORAGE_FALLBACK_RE.test(propAddressValue);
  const [savedAddressFallback, setSavedAddressFallback] = React.useState<string | null>(null);
  const effectiveAddress = propAddressValid
    ? propAddressValue
    : savedAddressFallback && !ADDRESS_STORAGE_FALLBACK_RE.test(savedAddressFallback)
    ? savedAddressFallback.trim()
    : "";
  const hasDeliveryAddress = Boolean(effectiveAddress);
  const [addressDraft, setAddressDraft] = React.useState<AddressDraft>(() =>
    parseAddress(effectiveAddress)
  );
  const [addressEditing, setAddressEditing] = React.useState(!hasDeliveryAddress);
  const [addressSaving, setAddressSaving] = React.useState(false);
  const [addressError, setAddressError] = React.useState<string | null>(null);
  const [addressSavedMsg, setAddressSavedMsg] = React.useState<string | null>(null);
  const flatInputRef = React.useRef<HTMLInputElement | null>(null);
  const lastSyncedAddressRef = React.useRef(propAddressValue);

  React.useEffect(() => {
    const next = (userAddress ?? "").trim();
    if (next === lastSyncedAddressRef.current) return;
    lastSyncedAddressRef.current = next;
    const validNext = Boolean(next) && !ADDRESS_STORAGE_FALLBACK_RE.test(next);
    if (!validNext) setSavedAddressFallback(null);
    setAddressDraft(parseAddress(validNext ? next : ""));
    setAddressEditing(!validNext);
    if (validNext) setAddressError(null);
  }, [userAddress]);

  function focusAddressEditor(message: string) {
    setAddressEditing(true);
    setAddressError(message);
    setAddressSavedMsg(null);
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const run = () => {
      const input = flatInputRef.current;
      if (!input) return;
      input.focus();
      try {
        input.scrollIntoView({
          behavior: reduce ? "auto" : "smooth",
          block: "nearest",
        });
      } catch {
        // scrollIntoView unavailable.
      }
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      setTimeout(run, 0);
    }
  }

  async function saveAddress() {
    if (addressSaving || confirming) return;
    const validation = validateAddressDraft(addressDraft);
    if (validation) {
      setAddressError(validation);
      setAddressSavedMsg(null);
      flatInputRef.current?.focus();
      return;
    }
    const formatted = formatAddressDraft(addressDraft);
    if (!formatted) {
      setAddressError(validation || DELIVERY_ADDRESS_REQUIRED);
      return;
    }
    setAddressSaving(true);
    setAddressError(null);
    setAddressSavedMsg(null);
    try {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: formatted }),
      });
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        setAddressError(
          typeof data?.message === "string" && data.message
            ? data.message
            : "Could not save your delivery address."
        );
        return;
      }
      const savedRaw = (data as { user?: { address?: unknown } })?.user?.address;
      const saved =
        typeof savedRaw === "string" && savedRaw.trim() && !ADDRESS_STORAGE_FALLBACK_RE.test(savedRaw)
          ? savedRaw.trim()
          : formatted;
      lastSyncedAddressRef.current = saved;
      setSavedAddressFallback(saved);
      setAddressDraft(parseAddress(saved));
      setAddressEditing(false);
      setAddressSavedMsg("Delivery address saved.");
      await onAddressSaved?.(saved);
    } catch {
      setAddressError("Network error while saving your delivery address.");
    } finally {
      setAddressSaving(false);
    }
  }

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

  // UI-only free-delivery indicator (never mutates cart/order totals).
  const freeDeliveryRemaining = Math.max(0, FREE_DELIVERY_THRESHOLD - displayTotal);
  const freeDeliveryUnlocked = freeDeliveryRemaining <= 0;
  const freeDeliveryProgress = Math.min(
    100,
    Math.max(0, Math.round((displayTotal / FREE_DELIVERY_THRESHOLD) * 100))
  );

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
  const cartReady = Boolean(
    cart &&
      cart.items.length > 0 &&
      !hasUnsafeItem &&
      !restaurantClosed
  );
  const canCheckout = Boolean(cartReady && hasDeliveryAddress && onCheckout);
  const canConfirm = Boolean(
    previewActive &&
      activePreview &&
      !hasUnsafeItem &&
      !restaurantClosed &&
      !confirming &&
      hasDeliveryAddress &&
      onConfirmPreview
  );

  async function handleFooterCta() {
    if (!hasDeliveryAddress) {
      focusAddressEditor(
        "Delivery address required. Add your delivery address before previewing or placing your order."
      );
      return;
    }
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

  // Keep the CTA clickable when address is the only missing requirement so a
  // click expands + focuses the inline address form immediately.
  const ctaDisabled = previewActive
    ? !activePreview || hasUnsafeItem || restaurantClosed || confirming || !onConfirmPreview
    : !cartReady || !onCheckout;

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

          <div className="thin-scrollbar flex-1 overflow-y-auto">
            <GroupOrderHostPanel
              restaurantId={cart.restaurant?.id ?? cart.cart?.restaurantId ?? null}
              disabled={confirming}
              onCartChanged={onRefresh}
            />
            <div
              className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3"
              aria-label="Delivery fee indicator"
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-[var(--color-text-primary)]">
                  <Truck
                    size={12}
                    className={
                      freeDeliveryUnlocked
                        ? "shrink-0 text-[var(--color-veg-green)]"
                        : "shrink-0 text-[var(--color-brand-primary)]"
                    }
                    aria-hidden="true"
                  />
                  {freeDeliveryUnlocked ? (
                    <span className="text-[var(--color-veg-green)]">Free delivery unlocked</span>
                  ) : (
                    <span>
                      Add{" "}
                      <span className="font-mono tabular-nums text-[var(--color-brand-text)]">
                        {inr(freeDeliveryRemaining)}
                      </span>{" "}
                      more for FREE delivery!
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-[9px] font-semibold uppercase tracking-[0.1em] text-[var(--color-text-muted)]">
                  UI indicator
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Free delivery progress"
                aria-valuemin={0}
                aria-valuemax={FREE_DELIVERY_THRESHOLD}
                aria-valuenow={Math.min(Math.round(displayTotal), FREE_DELIVERY_THRESHOLD)}
                aria-valuetext={
                  freeDeliveryUnlocked
                    ? "Free delivery unlocked"
                    : `${inr(freeDeliveryRemaining)} more for free delivery`
                }
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-subtle)]"
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none ${
                    freeDeliveryUnlocked
                      ? "bg-[var(--color-veg-green)]"
                      : "bg-[var(--color-brand-primary)]"
                  }`}
                  style={{ width: `${freeDeliveryProgress}%` }}
                />
              </div>
              <p className="mt-1.5 text-[10px] leading-snug text-[var(--color-text-muted)]">
                Delivery-fee indicator only — does not change your cart or committed order total.
              </p>
            </div>

            <div className="divide-y divide-[var(--color-border-subtle)] px-4">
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
                              <Loader2
                                size={13}
                                className="animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                              />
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
                              <Loader2
                                size={13}
                                className="animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                              />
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

            {/* Inline delivery address editor */}
            <section
              className="border-t border-[var(--color-border-subtle)] px-4 py-3"
              aria-label="Delivery address"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-muted)]">
                    <MapPin
                      size={12}
                      className="text-[var(--color-brand-primary)]"
                      aria-hidden="true"
                    />
                    Delivery address
                  </p>
                  {hasDeliveryAddress && !addressEditing ? (
                    <p className="mt-1 break-words text-xs font-medium leading-relaxed text-[var(--color-text-secondary)]">
                      {effectiveAddress}
                    </p>
                  ) : !hasDeliveryAddress && !addressEditing ? (
                    <p className="mt-1 text-xs font-semibold text-[var(--color-warn-text)]">
                      {DELIVERY_ADDRESS_REQUIRED}
                    </p>
                  ) : null}
                </div>
                {hasDeliveryAddress && !addressEditing && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddressEditing(true);
                      setAddressError(null);
                      setAddressSavedMsg(null);
                      setAddressDraft(parseAddress(effectiveAddress));
                    }}
                    disabled={confirming}
                    className="inline-flex min-h-[36px] max-md:min-h-[44px] shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] px-2.5 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-brand-primary)]/50 hover:bg-[var(--color-bg-accent-tint)] hover:text-[var(--color-brand-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
                  >
                    <Pencil size={11} aria-hidden="true" />
                    Edit
                  </button>
                )}
              </div>

              {!hasDeliveryAddress && !addressEditing && (
                <div className="mt-2 rounded-[10px] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-warn-text)]">
                  <p className="font-semibold">{DELIVERY_ADDRESS_REQUIRED}</p>
                  <p className="mt-0.5">
                    Add your delivery address to preview or place your order.
                  </p>
                </div>
              )}

              {addressEditing && (
                <div className="mt-2.5 space-y-2.5">
                  {!hasDeliveryAddress && (
                    <p className="rounded-[10px] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-warn-text)]">
                      <strong>{DELIVERY_ADDRESS_REQUIRED}.</strong> Add Flat/House,
                      Street/Area, and an optional landmark before continuing.
                    </p>
                  )}
                  <AddressFields
                    draft={addressDraft}
                    onChange={setAddressDraft}
                    flatInputRef={flatInputRef}
                    disabled={addressSaving || confirming}
                    error={addressError}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void saveAddress()}
                      disabled={addressSaving || confirming}
                      aria-label="Save delivery address"
                    >
                      {addressSaving ? (
                        <Loader2
                          size={13}
                          className="animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <Check size={13} aria-hidden="true" />
                      )}
                      {addressSaving ? "Saving…" : "Save address"}
                    </Button>
                    {hasDeliveryAddress && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setAddressEditing(false);
                          setAddressError(null);
                          setAddressDraft(parseAddress(effectiveAddress));
                        }}
                        disabled={addressSaving || confirming}
                      >
                        <X size={13} aria-hidden="true" />
                        Cancel
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {addressSavedMsg && (
                <p
                  role="status"
                  className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-veg-green)]"
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {addressSavedMsg}
                </p>
              )}
            </section>

            {/* UI-only delivery preferences, tip, and note */}
            <section
              className="space-y-3 border-t border-[var(--color-border-subtle)] px-4 py-3"
              aria-label="Delivery preferences"
            >
              <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-muted)]">
                Delivery preferences{" "}
                <span className="font-normal normal-case tracking-normal">· UI only</span>
              </p>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p
                      id={`${baseId}-cutlery-label`}
                      className="text-xs font-semibold text-[var(--color-text-primary)]"
                    >
                      Send cutlery
                    </p>
                    <p className="mt-0.5 text-[10px] leading-snug text-[var(--color-text-muted)]">
                      {prefs.cutlery ? "Include cutlery with this order." : "Only if needed"}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.cutlery}
                    aria-labelledby={`${baseId}-cutlery-label`}
                    disabled={confirming}
                    onClick={() => updatePrefs({ cutlery: !prefs.cutlery })}
                    className="inline-flex min-h-[36px] min-w-[44px] max-md:min-h-[44px] max-md:min-w-[48px] shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span
                      aria-hidden="true"
                      className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors duration-150 motion-reduce:transition-none ${
                        prefs.cutlery
                          ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)]"
                          : "border-[var(--color-border-strong)] bg-[var(--color-bg-subtle)]"
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 rounded-full bg-white shadow-[0_1px_2px_rgba(28,25,23,0.2)] transition-transform duration-150 motion-reduce:transition-none ${
                          prefs.cutlery ? "translate-x-[22px]" : "translate-x-[3px]"
                        }`}
                      />
                    </span>
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p
                      id={`${baseId}-nocontact-label`}
                      className="text-xs font-semibold text-[var(--color-text-primary)]"
                    >
                      No-contact delivery / Leave at door
                    </p>
                    <p className="mt-0.5 text-[10px] leading-snug text-[var(--color-text-muted)]">
                      {prefs.noContact ? "Leave at door" : "Hand to me"}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.noContact}
                    aria-labelledby={`${baseId}-nocontact-label`}
                    disabled={confirming}
                    onClick={() => updatePrefs({ noContact: !prefs.noContact })}
                    className="inline-flex min-h-[36px] min-w-[44px] max-md:min-h-[44px] max-md:min-w-[48px] shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span
                      aria-hidden="true"
                      className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors duration-150 motion-reduce:transition-none ${
                        prefs.noContact
                          ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)]"
                          : "border-[var(--color-border-strong)] bg-[var(--color-bg-subtle)]"
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 rounded-full bg-white shadow-[0_1px_2px_rgba(28,25,23,0.2)] transition-transform duration-150 motion-reduce:transition-none ${
                          prefs.noContact ? "translate-x-[22px]" : "translate-x-[3px]"
                        }`}
                      />
                    </span>
                  </button>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <Label className="mb-0">Delivery tip</Label>
                  <span className="text-[10px] font-medium text-[var(--color-text-muted)]">
                    UI only
                  </span>
                </div>
                <div
                  role="group"
                  aria-label="Tip amount"
                  className="mt-1.5 flex flex-wrap gap-1.5"
                >
                  {TIP_OPTIONS.map((amount) => {
                    const active = prefs.tip === amount;
                    return (
                      <button
                        key={amount}
                        type="button"
                        aria-pressed={active}
                        disabled={confirming}
                        onClick={() => updatePrefs({ tip: amount })}
                        className={`inline-flex min-h-[36px] max-md:min-h-[44px] cursor-pointer items-center justify-center rounded-full border px-3 font-mono text-xs font-semibold tabular-nums transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none ${
                          active
                            ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)] text-white"
                            : "border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-subtle)]"
                        }`}
                      >
                        {inr(amount)}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1 text-[10px] leading-snug text-[var(--color-text-muted)]">
                  Shown on your receipt — not added to the committed order total.
                </p>
              </div>

              <div>
                <Label htmlFor={`${baseId}-note`}>Delivery note</Label>
                <Input
                  id={`${baseId}-note`}
                  value={prefs.note}
                  maxLength={80}
                  disabled={confirming}
                  onChange={(e) => updatePrefs({ note: e.target.value })}
                  placeholder="Ring bell once"
                  autoComplete="off"
                />
              </div>

              <p className="text-[10px] leading-snug text-[var(--color-text-muted)]">
                These preferences are UI-only and never change prices, cart totals, or backend
                order totals.
              </p>
            </section>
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
                !hasDeliveryAddress
                  ? "Delivery address required — add address to continue"
                  : previewActive
                  ? `Confirm and place order for ${inr(previewTotal)}`
                  : previewExpired
                  ? "Refresh expired order preview"
                  : "Preview order in chat"
              }
            >
              {confirming && previewActive ? (
                <>
                  <Loader2
                    size={15}
                    className="animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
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
              {!hasDeliveryAddress
                ? "Delivery address required — add it above to preview or place your order."
                : hasUnsafeItem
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
