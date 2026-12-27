"use client";

import * as React from "react";
import {
  Clock,
  Flame,
  Loader2,
  MapPin,
  Minus,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Users,
  UtensilsCrossed,
} from "lucide-react";
import { Button, Card, Input, Label, Pill } from "@/components/ui/primitives";
import { DishThumb } from "./DishThumb";
import { FssaiMark } from "./FssaiMark";
import { cn, formatDateTime, formatEta, inr } from "@/lib/utils";
import { formatAllergenLabel } from "@/lib/ui/dishMedia";
import type {
  GroupOrderMenuItem,
  GroupOrderView,
} from "@/lib/client-types";

const NAME_STORAGE_KEY = "twiggy_genie_group_name";
const POLL_INTERVAL_MS = 3000;

function normalizeName(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function statusLabel(status: GroupOrderView["groupOrder"]["status"]): string {
  switch (status) {
    case "OPEN":
      return "Open";
    case "LOCKED":
      return "Locked";
    case "MERGED":
      return "Merged by host";
    case "CANCELLED":
      return "Cancelled";
    default:
      return status;
  }
}

export function GroupOrderClient({ code }: { code: string }) {
  const [view, setView] = React.useState<GroupOrderView | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [name, setName] = React.useState("");
  const [nameReady, setNameReady] = React.useState(false);
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [pendingDishId, setPendingDishId] = React.useState<string | null>(null);
  const nameInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    let saved = "";
    try {
      saved = window.sessionStorage.getItem(NAME_STORAGE_KEY)?.trim() || "";
    } catch {
      // Storage may be unavailable (private mode).
    }
    if (saved) setName(saved);
    setNameReady(true);
  }, []);

  React.useEffect(() => {
    if (!nameReady) return;
    try {
      const trimmed = normalizeName(name);
      if (trimmed) window.sessionStorage.setItem(NAME_STORAGE_KEY, trimmed);
      else window.sessionStorage.removeItem(NAME_STORAGE_KEY);
    } catch {
      // Storage may be unavailable (private mode).
    }
  }, [name, nameReady]);

  const loadView = React.useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await fetch(
          `/api/group-orders/${encodeURIComponent(code)}`,
          { cache: "no-store" }
        );
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        if (!res.ok) {
          if (!opts?.silent) {
            setLoadError(
              typeof data?.message === "string" && data.message
                ? data.message
                : "Could not load this group order."
            );
          }
          return;
        }
        setView(data as GroupOrderView);
        setLoadError(null);
      } catch {
        if (!opts?.silent) {
          setLoadError("Network error while loading this group order.");
        }
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [code]
  );

  React.useEffect(() => {
    void loadView();
  }, [loadView]);

  const pollActive = Boolean(
    view && view.groupOrder.status === "OPEN" && !view.groupOrder.isExpired
  );

  React.useEffect(() => {
    if (!pollActive) return;
    const timer = window.setInterval(() => {
      void loadView({ silent: true });
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [pollActive, loadView]);

  const normalizedName = normalizeName(name);
  const canEdit = Boolean(
    view &&
      view.groupOrder.status === "OPEN" &&
      !view.groupOrder.isExpired &&
      view.restaurant.isOpen
  );

  async function changeQuantity(dish: GroupOrderMenuItem, delta: 1 | -1) {
    if (!view || pendingDishId) return;
    if (!normalizedName) {
      setNameError("Enter your name so friends know who ordered what.");
      setActionError(null);
      nameInputRef.current?.focus();
      return;
    }
    if (!canEdit) return;

    const existing =
      delta < 0
        ? view.items.find(
            (item) =>
              item.dishId === dish.id && item.participantName === normalizedName
          )
        : undefined;
    const currentQty = existing
      ? existing.quantity
      : view.items.find(
          (item) =>
            item.dishId === dish.id && item.participantName === normalizedName
        )?.quantity ?? 0;
    const nextQty = currentQty + delta;
    if (nextQty < 0) return;
    if (nextQty > 10) {
      setActionError("You can add up to 10 of one dish per person.");
      return;
    }

    setActionError(null);
    setNameError(null);
    setPendingDishId(dish.id);
    try {
      let res: Response;
      if (nextQty === 0) {
        const target =
          existing ??
          view.items.find(
            (item) =>
              item.dishId === dish.id && item.participantName === normalizedName
          );
        if (!target) return;
        res = await fetch(
          `/api/group-orders/${encodeURIComponent(code)}/items/${encodeURIComponent(target.id)}`,
          { method: "DELETE" }
        );
      } else {
        res = await fetch(`/api/group-orders/${encodeURIComponent(code)}/items`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            participantName: normalizedName,
            dishId: dish.id,
            quantity: nextQty,
          }),
        });
      }
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        setActionError(
          typeof data?.message === "string" && data.message
            ? data.message
            : "Could not update this dish."
        );
        return;
      }
      if (
        data &&
        typeof data === "object" &&
        "groupOrder" in data &&
        "items" in data
      ) {
        setView(data as GroupOrderView);
      } else {
        await loadView({ silent: true });
      }
    } catch {
      setActionError("Network error while updating this dish. Please try again.");
    } finally {
      setPendingDishId(null);
    }
  }

  return (
    <div className="min-h-screen bg-[var(--color-bg-canvas)]">
      <header className="sticky top-0 z-30 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] shadow-[0_1px_2px_rgba(28,25,23,0.04)]">
        <div className="mx-auto flex h-[56px] w-full max-w-[1240px] items-center gap-2.5 px-4 sm:gap-3 lg:px-6">
          <a
            href="/"
            className="flex min-h-[44px] shrink-0 items-center gap-2.5 rounded-[10px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]"
          >
            <span
              className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-brand-primary)] text-white shadow-[0_8px_18px_-10px_rgba(204,61,0,0.8)]"
              aria-hidden="true"
            >
              <Sparkles size={15} />
            </span>
            <span className="font-display text-lg font-bold tracking-tight text-[var(--color-brand-primary)]">
              Twiggy Genie
            </span>
          </a>
          <span className="hidden items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-secondary)] sm:inline-flex">
            <Users size={12} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
            Group Order
          </span>
          <span className="ml-auto inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--color-text-secondary)] max-md:min-h-[44px]">
            <span className="text-[9px] font-sans font-medium uppercase tracking-[0.1em] text-[var(--color-text-muted)]">
              Code
            </span>
            {code}
          </span>
        </div>
      </header>

      {loading && !view ? (
        <main className="mx-auto flex w-full max-w-[680px] flex-col items-center px-4 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-[14px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]">
            <Loader2
              size={22}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          </span>
          <p className="mt-4 font-display text-lg font-semibold tracking-tight text-[var(--color-text-primary)]">
            Loading group order…
          </p>
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">
            Fetching the live menu and everyone&apos;s picks.
          </p>
        </main>
      ) : !view ? (
        <main className="mx-auto flex w-full max-w-[520px] flex-col px-4 py-14">
          <Card className="p-6 text-center">
            <span
              className="mx-auto flex h-11 w-11 items-center justify-center rounded-[12px] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
              aria-hidden="true"
            >
              <ShieldAlert size={19} />
            </span>
            <h1 className="mt-3 font-display text-xl font-semibold tracking-tight text-[var(--color-text-primary)]">
              Group order unavailable
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--color-text-secondary)]">
              {loadError || "This group order link is invalid or has been removed."}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <Button type="button" onClick={() => void loadView()} className="min-h-[44px]">
                <RefreshCw size={14} aria-hidden="true" />
                Try again
              </Button>
              <a
                href="/"
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--radius-button)] border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] px-3.5 text-sm font-medium text-[var(--color-text-primary)] transition-colors duration-150 hover:bg-[var(--color-bg-subtle)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] motion-reduce:transition-none"
              >
                Open Twiggy Genie
              </a>
            </div>
          </Card>
        </main>
      ) : (
        <main className="mx-auto grid w-full max-w-[1240px] gap-4 p-3 sm:p-4 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-5 lg:p-6 xl:grid-cols-[minmax(0,1fr)_384px]">
          <div className="min-w-0 space-y-4">
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-start gap-3 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-4 sm:p-5">
                <span
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
                  aria-hidden="true"
                >
                  <UtensilsCrossed size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--color-text-muted)]">
                    Ordering together · Host {view.groupOrder.hostName}
                  </p>
                  <h1 className="mt-1 font-display text-[1.55rem] font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
                    {view.restaurant.name}
                  </h1>
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-text-secondary)]">
                    <span className="inline-flex items-center gap-1">
                      <MapPin
                        size={12}
                        className="text-[var(--color-brand-primary)]"
                        aria-hidden="true"
                      />
                      {view.restaurant.cuisine} · {view.restaurant.city}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Clock size={12} aria-hidden="true" />
                      ETA{" "}
                      <span className="font-mono font-semibold tabular-nums text-[var(--color-text-secondary)]">
                        {formatEta(view.restaurant.etaMinutes)}
                      </span>
                    </span>
                    {view.restaurant.rating > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Star
                          size={12}
                          className="fill-[var(--color-brand-glow)] text-[var(--color-brand-primary)]"
                          aria-hidden="true"
                        />
                        <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                          {view.restaurant.rating.toFixed(1)}
                        </span>
                      </span>
                    )}
                  </p>
                </div>
                <Pill
                  className={
                    view.restaurant.isOpen
                      ? "border border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)] text-[var(--color-veg-green)]"
                      : "border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
                  }
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      view.restaurant.isOpen
                        ? "bg-[var(--color-veg-green)]"
                        : "bg-[var(--color-guardrail-text)]"
                    }`}
                    aria-hidden="true"
                  />
                  {view.restaurant.isOpen ? "Open" : "Closed"}
                </Pill>
              </div>
              <div className="px-4 py-3 sm:px-5">
                <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
                  {view.restaurant.description}
                </p>
                <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--color-text-muted)]">
                  <span>
                    Group code{" "}
                    <span className="font-mono font-semibold text-[var(--color-text-primary)]">
                      {view.groupOrder.code}
                    </span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {view.groupOrder.isExpired
                      ? "Session expired"
                      : `Open until ${formatDateTime(view.groupOrder.expiresAt)}`}
                  </span>
                </p>
              </div>
            </Card>

            {view.groupOrder.status === "MERGED" && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3.5 py-3 text-xs leading-relaxed text-[var(--color-text-secondary)]"
              >
                <Users
                  size={14}
                  className="mt-0.5 shrink-0 text-[var(--color-brand-primary)]"
                  aria-hidden="true"
                />
                <span>
                  This group order was merged into {view.groupOrder.hostName}&apos;s cart.
                  Dishes are locked while the host finishes checkout.
                </span>
              </div>
            )}
            {view.groupOrder.status === "LOCKED" && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-3.5 py-3 text-xs leading-relaxed text-[var(--color-warn-text)]"
              >
                <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>This group order is locked. Ask the host to reopen or start a new one.</span>
              </div>
            )}
            {view.groupOrder.status === "CANCELLED" && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3.5 py-3 text-xs leading-relaxed text-[var(--color-guardrail-text)]"
              >
                <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>This group order was cancelled by the host.</span>
              </div>
            )}
            {view.groupOrder.status === "OPEN" && view.groupOrder.isExpired && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-3.5 py-3 text-xs leading-relaxed text-[var(--color-warn-text)]"
              >
                <Clock size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  This group order&apos;s 2-hour window has expired. Ask the host to start a
                  fresh one from their cart.
                </span>
              </div>
            )}
            {view.groupOrder.status === "OPEN" &&
              !view.groupOrder.isExpired &&
              !view.restaurant.isOpen && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3.5 py-3 text-xs leading-relaxed text-[var(--color-guardrail-text)]"
                >
                  <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    This restaurant is closed right now. You can browse the menu, but dishes
                    cannot be added until it reopens.
                  </span>
                </div>
              )}

            <Card className="p-4 sm:p-5">
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-[200px] flex-1">
                  <Label htmlFor="group-participant-name">Your name</Label>
                  <Input
                    id="group-participant-name"
                    ref={nameInputRef}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (nameError) setNameError(null);
                    }}
                    onBlur={() => setName((prev) => normalizeName(prev))}
                    placeholder="e.g. Rohan"
                    maxLength={40}
                    autoComplete="nickname"
                    aria-invalid={Boolean(nameError)}
                    aria-describedby={
                      nameError ? "group-name-error" : "group-name-hint"
                    }
                  />
                </div>
                <Pill
                  className={cn(
                    "border",
                    normalizedName
                      ? "border-[var(--color-brand-primary)]/25 bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]"
                      : "border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] text-[var(--color-text-secondary)]"
                  )}
                >
                  {normalizedName
                    ? `Ordering as ${normalizedName}`
                    : "Add your name to order"}
                </Pill>
              </div>
              {nameError ? (
                <p
                  id="group-name-error"
                  role="alert"
                  className="mt-2 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
                >
                  {nameError}
                </p>
              ) : (
                <p id="group-name-hint" className="mt-1.5 text-[11px] text-[var(--color-text-muted)]">
                  Saved in this browser tab so every dish stays under your name in the split
                  bill.
                </p>
              )}
              {actionError && (
                <p
                  role="alert"
                  className="mt-2 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
                >
                  {actionError}
                </p>
              )}
            </Card>

            <section aria-label="Restaurant menu" className="space-y-2.5">
              <div className="flex items-baseline justify-between gap-2 px-1">
                <h2 className="font-display text-base font-semibold tracking-tight text-[var(--color-text-primary)]">
                  Menu
                </h2>
                <span className="text-[11px] text-[var(--color-text-muted)]">
                  <span className="font-mono tabular-nums">{view.menu.length}</span> dishes ·
                  live menu prices
                </span>
              </div>
              {view.menu.length === 0 ? (
                <Card className="px-4 py-8 text-center">
                  <p className="text-sm font-semibold text-[var(--color-text-primary)]">
                    No dishes listed right now
                  </p>
                  <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                    Ask the host to pick another open restaurant.
                  </p>
                </Card>
              ) : (
                <div className="space-y-2.5">
                  {view.menu.map((dish) => {
                    const existing = normalizedName
                      ? view.items.find(
                          (item) =>
                            item.dishId === dish.id &&
                            item.participantName === normalizedName
                        )
                      : undefined;
                    const qty = existing?.quantity ?? 0;
                    const pending = pendingDishId === dish.id;
                    return (
                      <Card
                        key={dish.id}
                        className={cn(
                          "p-3 sm:p-3.5",
                          qty > 0 &&
                            "border-[var(--color-brand-primary)]/35 bg-[var(--color-bg-accent-tint)]/40"
                        )}
                      >
                        <div className="flex items-start gap-3">
                          <div className="w-[84px] shrink-0 sm:w-[96px]">
                            <DishThumb
                              name={dish.name}
                              className="aspect-[4/3] w-full border border-[var(--color-border-subtle)]"
                              rounded="rounded-[10px]"
                              iconSize={18}
                              showCaption
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold leading-snug text-[var(--color-text-primary)]">
                                  {dish.name}
                                </p>
                                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                                  <FssaiMark
                                    vegType={dish.vegType}
                                    jainFriendly={dish.jainFriendly}
                                  />
                                  {dish.spiceLevel > 0 && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--color-warn-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-warn-text)]">
                                      <Flame size={10} aria-hidden="true" />
                                      Spice {dish.spiceLevel}
                                    </span>
                                  )}
                                  <span className="text-[10px] text-[var(--color-text-muted)]">
                                    {dish.prepMinutes} min prep
                                  </span>
                                </div>
                              </div>
                              <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--color-text-primary)]">
                                {inr(dish.price)}
                              </span>
                            </div>
                            {Array.isArray(dish.allergens) && dish.allergens.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {dish.allergens.map((allergen) => (
                                  <span
                                    key={allergen}
                                    className="rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-1.5 py-0 text-[10px] font-medium text-[var(--color-text-secondary)]"
                                  >
                                    Contains {formatAllergenLabel(allergen)}
                                  </span>
                                ))}
                              </div>
                            )}
                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] text-[var(--color-text-muted)]">
                                {qty > 0 ? (
                                  <>
                                    <span className="font-mono font-semibold tabular-nums text-[var(--color-brand-text)]">
                                      {qty}
                                    </span>{" "}
                                    in your share ·{" "}
                                    <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                                      {inr(qty * dish.price)}
                                    </span>
                                  </>
                                ) : (
                                  "Add to your share"
                                )}
                              </span>
                              <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-1">
                                <button
                                  type="button"
                                  onClick={() => void changeQuantity(dish, -1)}
                                  disabled={!canEdit || pendingDishId !== null || qty === 0}
                                  aria-label={`Decrease ${dish.name} quantity`}
                                  className="inline-flex h-11 w-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none md:h-9 md:w-9 md:min-h-[36px] md:min-w-[36px]"
                                >
                                  {pending ? (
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
                                  aria-label={`${dish.name} quantity ${qty}`}
                                >
                                  {qty}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void changeQuantity(dish, 1)}
                                  disabled={!canEdit || pendingDishId !== null || qty >= 10}
                                  aria-label={`Increase ${dish.name} quantity`}
                                  className="inline-flex h-11 w-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none md:h-9 md:w-9 md:min-h-[36px] md:min-w-[36px]"
                                >
                                  {pending ? (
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
                            </div>
                          </div>
                        </div>
                      </Card>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <aside className="min-w-0 lg:sticky lg:top-[72px] lg:self-start">
            <Card className="flex flex-col overflow-hidden lg:max-h-[calc(100vh-88px)]">
              <div className="flex items-center gap-2.5 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
                  aria-hidden="true"
                >
                  <Users size={15} />
                </span>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
                    Who Ordered What
                  </p>
                  <p className="mt-0.5 flex items-center gap-1 text-[10px] leading-tight text-[var(--color-text-muted)]">
                    {pollActive && (
                      <span
                        className="status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-veg-green)]"
                        aria-hidden="true"
                      />
                    )}
                    {pollActive ? "Live · refreshes every 3s" : statusLabel(view.groupOrder.status)}
                  </p>
                </div>
                <Pill className="ml-auto shrink-0 border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] text-[var(--color-text-secondary)]">
                  <span className="font-mono tabular-nums">{view.participantCount}</span>{" "}
                  {view.participantCount === 1 ? "person" : "people"}
                </Pill>
              </div>
              <div className="thin-scrollbar flex-1 overflow-y-auto">
                {view.perPerson.length === 0 ? (
                  <div className="px-4 py-8 text-center">
                    <span
                      className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)]"
                      aria-hidden="true"
                    >
                      <UtensilsCrossed size={16} />
                    </span>
                    <p className="mt-2.5 text-sm font-semibold text-[var(--color-text-primary)]">
                      No dishes yet
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-muted)]">
                      Add your name and pick something from the menu — everyone&apos;s share
                      appears here live.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--color-border-subtle)]">
                    {view.perPerson.map((person) => {
                      const isMe = Boolean(
                        normalizedName && person.participantName === normalizedName
                      );
                      const isHost = person.participantName === view.groupOrder.hostName;
                      return (
                        <section
                          key={person.participantName}
                          aria-label={`${person.participantName} order`}
                          className={cn("px-4 py-3", isMe && "bg-[var(--color-bg-canvas)]")}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <p className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--color-text-primary)]">
                              <span className="truncate">{person.participantName}</span>
                              {isHost && (
                                <span className="rounded-full bg-[var(--color-bg-subtle)] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-secondary)]">
                                  Host
                                </span>
                              )}
                              {isMe && (
                                <span className="rounded-full bg-[var(--color-bg-accent-tint)] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-[var(--color-brand-text)]">
                                  You
                                </span>
                              )}
                            </p>
                            <span
                              className="shrink-0 font-mono text-xs font-semibold tabular-nums text-[var(--color-text-primary)]"
                              aria-label={`${person.participantName} subtotal ${inr(person.subtotal)}`}
                            >
                              {inr(person.subtotal)}
                            </span>
                          </div>
                          <ul className="mt-1.5 space-y-1">
                            {person.items.map((item) => (
                              <li
                                key={item.id}
                                className="flex items-start justify-between gap-2 text-[11px] leading-snug text-[var(--color-text-secondary)]"
                              >
                                <span className="min-w-0">
                                  <span className="font-mono tabular-nums text-[var(--color-text-muted)]">
                                    {item.quantity} ×{" "}
                                  </span>
                                  <span className="break-words">{item.name}</span>
                                </span>
                                <span className="shrink-0 font-mono tabular-nums text-[var(--color-text-secondary)]">
                                  {inr(item.lineTotal)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </section>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3.5">
                <div className="flex items-end justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      Group total ({view.totalItems} item{view.totalItems === 1 ? "" : "s"})
                    </p>
                    <p className="mt-0.5 text-[10px] text-[var(--color-text-muted)]">
                      Item subtotals from live menu prices
                    </p>
                  </div>
                  <p
                    className="shrink-0 font-mono text-[1.35rem] font-bold leading-none tabular-nums text-[var(--color-text-primary)]"
                    aria-label={`Group grand total ${inr(view.grandTotal)}`}
                  >
                    {inr(view.grandTotal)}
                  </p>
                </div>
                <p className="mt-2.5 flex items-start gap-1.5 text-[10px] leading-relaxed text-[var(--color-text-muted)]">
                  <ShieldCheck
                    size={12}
                    className="mt-0.5 shrink-0 text-[var(--color-veg-green)]"
                    aria-hidden="true"
                  />
                  The host merges safe items into their cart, where diet, allergen, and
                  &gt;₹2,000 confirmation checks still run before checkout.
                </p>
              </div>
            </Card>
          </aside>
        </main>
      )}
    </div>
  );
}
