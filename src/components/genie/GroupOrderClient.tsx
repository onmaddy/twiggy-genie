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
import { buildMenuGroups } from "@/lib/commerce/menuGrouping";
import { normalizeGroupOrderView } from "@/lib/commerce/groupOrderSync";
import type {
  GroupOrderMenuGroup,
  GroupOrderMenuVariantOption,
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
  const [selectedVariantByGroup, setSelectedVariantByGroup] = React.useState<
    Record<string, string>
  >({});
  const nameInputRef = React.useRef<HTMLInputElement | null>(null);
  const loadSeqRef = React.useRef(0);
  const mutationVersionRef = React.useRef(0);
  const mutationInFlightRef = React.useRef(false);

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
      const silent = Boolean(opts?.silent);
      if (silent && mutationInFlightRef.current) return;
      const seq = ++loadSeqRef.current;
      const versionAtStart = mutationVersionRef.current;
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await fetch(
          `/api/group-orders/${encodeURIComponent(code)}`,
          { cache: "no-store" }
        );
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        // A newer local mutation or load superseded this response. Applying a
        // stale poll would wipe a just-added member share.
        if (seq !== loadSeqRef.current) return;
        if (
          silent &&
          (mutationInFlightRef.current ||
            versionAtStart !== mutationVersionRef.current)
        ) {
          return;
        }
        if (!res.ok) {
          if (!silent) {
            setLoadError(
              typeof data?.message === "string" && data.message
                ? data.message
                : "Could not load this group order."
            );
          }
          return;
        }
        setView(normalizeGroupOrderView(data as GroupOrderView));
        setLoadError(null);
      } catch {
        if (!silent) {
          setLoadError("Network error while loading this group order.");
        }
      } finally {
        if (!silent) setLoading(false);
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
      if (mutationInFlightRef.current) return;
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

  const menuGroups = React.useMemo<GroupOrderMenuGroup[]>(() => {
    if (!view) return [];
    if (Array.isArray(view.menuGroups) && view.menuGroups.length > 0) {
      return view.menuGroups;
    }
    return buildMenuGroups(view.menu);
  }, [view]);

  const variantOptionCount = React.useMemo(
    () => menuGroups.reduce((sum, group) => sum + group.variants.length, 0),
    [menuGroups]
  );

  function participantShareForOption(
    option: GroupOrderMenuVariantOption
  ): { quantity: number; subtotal: number } {
    if (!view || !normalizedName) return { quantity: 0, subtotal: 0 };
    const memberIds = new Set(option.memberDishIds);
    let quantity = 0;
    let subtotal = 0;
    for (const item of view.items) {
      if (item.participantName !== normalizedName) continue;
      if (!memberIds.has(item.dishId)) continue;
      quantity += item.quantity;
      subtotal += item.lineTotal;
    }
    return { quantity, subtotal };
  }

  async function changeQuantity(
    group: GroupOrderMenuGroup,
    option: GroupOrderMenuVariantOption,
    delta: 1 | -1
  ) {
    if (!view || pendingDishId) return;
    if (!normalizedName) {
      setNameError("Enter your name so friends know who ordered what.");
      setActionError(null);
      nameInputRef.current?.focus();
      return;
    }
    if (!canEdit) return;

    const memberIds = new Set(option.memberDishIds);
    const existingItems = view.items.filter(
      (item) =>
        item.participantName === normalizedName && memberIds.has(item.dishId)
    );
    const currentQty = existingItems.reduce((sum, item) => sum + item.quantity, 0);
    const nextTotal = currentQty + delta;
    if (nextTotal < 0) return;
    if (nextTotal > 10) {
      setActionError("You can add up to 10 of one dish per person.");
      return;
    }

    setActionError(null);
    setNameError(null);
    const pendingTargetId = existingItems[0]?.dishId ?? option.dish.id;
    setPendingDishId(pendingTargetId);
    mutationInFlightRef.current = true;
    mutationVersionRef.current += 1;
    let shouldReload = false;
    try {
      let res: Response;
      if (delta < 0) {
        const target = existingItems[existingItems.length - 1];
        if (!target) return;
        if (target.quantity > 1) {
          res = await fetch(
            `/api/group-orders/${encodeURIComponent(code)}/items`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                participantName: normalizedName,
                dishId: target.dishId,
                quantity: target.quantity - 1,
              }),
            }
          );
        } else {
          res = await fetch(
            `/api/group-orders/${encodeURIComponent(code)}/items/${encodeURIComponent(target.id)}`,
            { method: "DELETE" }
          );
        }
      } else {
        const target = existingItems[0];
        res = await fetch(`/api/group-orders/${encodeURIComponent(code)}/items`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            participantName: normalizedName,
            dishId: target?.dishId ?? option.dish.id,
            quantity: (target?.quantity ?? 0) + 1,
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
        const nextView = normalizeGroupOrderView(data as GroupOrderView);
        mutationVersionRef.current += 1;
        setView(nextView);
      } else {
        shouldReload = true;
      }
    } catch {
      setActionError("Network error while updating this dish. Please try again.");
    } finally {
      mutationInFlightRef.current = false;
      setPendingDishId(null);
      if (shouldReload) {
        void loadView({ silent: true });
      }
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
                  <span className="font-mono tabular-nums">{menuGroups.length}</span> dishes ·{" "}
                  <span className="font-mono tabular-nums">{variantOptionCount}</span> options ·
                  live menu prices
                </span>
              </div>
              {menuGroups.length === 0 ? (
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
                  {menuGroups.map((group) => {
                    const existingGroupVariant =
                      normalizedName && view
                        ? group.variants.find((variant) =>
                            view.items.some(
                              (item) =>
                                item.participantName === normalizedName &&
                                variant.memberDishIds.includes(item.dishId)
                            )
                          )
                        : undefined;
                    const explicitVariantKey = selectedVariantByGroup[group.key];
                    const selectedOption =
                      group.variants.find(
                        (variant) => variant.key === explicitVariantKey
                      ) ??
                      existingGroupVariant ??
                      group.variants.find((variant) => variant.key === "regular") ??
                      group.variants[0];
                    if (!selectedOption) return null;
                    const dish = selectedOption.dish;
                    const share = participantShareForOption(selectedOption);
                    const qty = share.quantity;
                    const pending = Boolean(
                      pendingDishId &&
                        selectedOption.memberDishIds.includes(pendingDishId)
                    );
                    const optionLabel =
                      selectedOption.variant === "Regular"
                        ? group.name
                        : `${group.name} (${selectedOption.variant})`;
                    const showSingleVariantBadge =
                      group.variants.length === 1 &&
                      selectedOption.variant !== "Regular";
                    return (
                      <Card
                        key={group.key}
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
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p className="text-sm font-semibold leading-snug text-[var(--color-text-primary)]">
                                    {group.name}
                                  </p>
                                  {showSingleVariantBadge && (
                                    <span className="rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-text-secondary)]">
                                      {selectedOption.variant}
                                    </span>
                                  )}
                                </div>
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
                            {group.variants.length > 1 && (
                              <div
                                role="radiogroup"
                                aria-label={`Choose size or variant for ${group.name}`}
                                className="mt-2 flex flex-wrap gap-1.5"
                              >
                                {group.variants.map((variant) => {
                                  const active = variant.key === selectedOption.key;
                                  const variantQty =
                                    participantShareForOption(variant).quantity;
                                  return (
                                    <button
                                      key={variant.key}
                                      type="button"
                                      role="radio"
                                      aria-checked={active}
                                      onClick={() =>
                                        setSelectedVariantByGroup((prev) => ({
                                          ...prev,
                                          [group.key]: variant.key,
                                        }))
                                      }
                                      className={cn(
                                        "inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] motion-reduce:transition-none md:min-h-[36px]",
                                        active
                                          ? "border-[var(--color-brand-primary)] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]"
                                          : "border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]"
                                      )}
                                    >
                                      <span>{variant.variant}</span>
                                      <span className="font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
                                        {inr(variant.dish.price)}
                                      </span>
                                      {variantQty > 0 && (
                                        <span
                                          className="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-[var(--color-brand-primary)] px-1 font-mono text-[9px] font-semibold leading-[1.15rem] tabular-nums text-white"
                                          aria-label={`${variantQty} in your share`}
                                        >
                                          {variantQty}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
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
                                      {inr(share.subtotal)}
                                    </span>
                                  </>
                                ) : (
                                  "Add to your share"
                                )}
                              </span>
                              <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    void changeQuantity(group, selectedOption, -1)
                                  }
                                  disabled={!canEdit || pendingDishId !== null || qty === 0}
                                  aria-label={`Decrease ${optionLabel} quantity`}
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
                                  aria-label={`${optionLabel} quantity ${qty}`}
                                >
                                  {qty}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void changeQuantity(group, selectedOption, 1)
                                  }
                                  disabled={!canEdit || pendingDishId !== null || qty >= 10}
                                  aria-label={`Increase ${optionLabel} quantity`}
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
