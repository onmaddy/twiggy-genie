"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Link2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Users,
} from "lucide-react";
import { Button, Pill } from "@/components/ui/primitives";
import { inr } from "@/lib/utils";
import { cn } from "@/lib/utils";
import type {
  GroupOrderBlockedItem,
  GroupOrderMergeResponse,
  GroupOrderMergedItem,
  GroupOrderView,
} from "@/lib/client-types";

const POLL_INTERVAL_MS = 3000;

type MergeSummary = {
  mergedItems: GroupOrderMergedItem[];
  blockedItems: GroupOrderBlockedItem[];
};

function absoluteShareUrl(raw: string): string {
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (typeof window !== "undefined") {
    return `${window.location.origin}${raw.startsWith("/") ? "" : "/"}${raw}`;
  }
  return raw;
}

export function GroupOrderHostPanel({
  restaurantId,
  disabled = false,
  onCartChanged,
}: {
  restaurantId: string | null;
  disabled?: boolean;
  onCartChanged: () => void | Promise<void>;
}) {
  const [group, setGroup] = React.useState<GroupOrderView | null>(null);
  const [shareUrl, setShareUrl] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [merging, setMerging] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [copyError, setCopyError] = React.useState<string | null>(null);
  const [mergeSummary, setMergeSummary] = React.useState<MergeSummary | null>(null);
  const linkInputRef = React.useRef<HTMLInputElement | null>(null);
  const copiedTimerRef = React.useRef<number | null>(null);
  const activeCodeRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const code = group?.groupOrder.code ?? null;
  const status = group?.groupOrder.status ?? null;
  const isOpen = status === "OPEN" && !group?.groupOrder.isExpired;
  const pollActive = Boolean(code && isOpen && !merging);

  const fetchView = React.useCallback(
    async (targetCode: string, opts?: { silent?: boolean }) => {
      try {
        const res = await fetch(
          `/api/group-orders/${encodeURIComponent(targetCode)}`,
          { cache: "no-store" }
        );
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        if (!res.ok) {
          if (!opts?.silent && activeCodeRef.current === targetCode) {
            setError(
              typeof data?.message === "string" && data.message
                ? data.message
                : "Could not refresh the group order."
            );
          }
          return;
        }
        if (activeCodeRef.current === targetCode) {
          setGroup(data as GroupOrderView);
        }
      } catch {
        if (!opts?.silent && activeCodeRef.current === targetCode) {
          setError("Network error while refreshing the group order.");
        }
      }
    },
    []
  );

  React.useEffect(() => {
    if (!pollActive || !code) return;
    const timer = window.setInterval(() => {
      void fetchView(code, { silent: true });
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [pollActive, code, fetchView]);

  async function createGroup() {
    if (creating || disabled) return;
    setCreating(true);
    setError(null);
    setMergeSummary(null);
    setCopied(false);
    setCopyError(null);
    try {
      const res = await fetch("/api/group-orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(restaurantId ? { restaurantId } : {}),
      });
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        setError(
          typeof data?.message === "string" && data.message
            ? data.message
            : "Could not start a group order."
        );
        return;
      }
      const nextCode = typeof data?.code === "string" ? data.code : "";
      if (!nextCode) {
        setError("Could not start a group order.");
        return;
      }
      activeCodeRef.current = nextCode;
      const rawShare =
        typeof data?.shareUrl === "string" && data.shareUrl
          ? data.shareUrl
          : `/group/${nextCode}`;
      setShareUrl(absoluteShareUrl(rawShare));
      await fetchView(nextCode);
    } catch {
      setError("Network error while starting a group order. Please try again.");
    } finally {
      setCreating(false);
    }
  }

  async function copyInviteLink() {
    const target = shareUrl;
    if (!target) return;
    setCopyError(null);
    let ok = false;
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(target);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const input = linkInputRef.current;
        if (input) {
          input.focus();
          input.select();
          input.setSelectionRange(0, input.value.length);
          ok =
            typeof document !== "undefined" &&
            typeof document.execCommand === "function" &&
            document.execCommand("copy");
        }
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, 2200);
    } else {
      setCopyError("Copy failed — select the link and copy it manually.");
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
    }
  }

  async function mergeGroup() {
    if (!code || merging || disabled) return;
    setMerging(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/group-orders/${encodeURIComponent(code)}/merge`,
        { method: "POST" }
      );
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        setError(
          typeof data?.message === "string" && data.message
            ? data.message
            : "Could not merge the group order into your cart."
        );
        return;
      }
      const merged = data as GroupOrderMergeResponse;
      setGroup(merged as GroupOrderView);
      setMergeSummary({
        mergedItems: Array.isArray(merged.mergedItems) ? merged.mergedItems : [],
        blockedItems: Array.isArray(merged.blockedItems) ? merged.blockedItems : [],
      });
      setCopied(false);
      await onCartChanged();
    } catch {
      setError("Network error while merging the group order. Please try again.");
    } finally {
      setMerging(false);
    }
  }

  function resetGroup() {
    activeCodeRef.current = null;
    setGroup(null);
    setShareUrl(null);
    setError(null);
    setCopied(false);
    setCopyError(null);
    setMergeSummary(null);
  }

  if (!group) {
    return (
      <section
        aria-label="Group order"
        className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3"
      >
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-primary)]">
            <Users
              size={13}
              className="text-[var(--color-brand-primary)]"
              aria-hidden="true"
            />
            Ordering with friends?
          </p>
          <p className="mt-0.5 text-[10px] leading-snug text-[var(--color-text-muted)]">
            Share a link, let everyone pick dishes, then merge into this cart.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void createGroup()}
          disabled={creating || disabled || !restaurantId}
          className="min-h-[36px] max-md:min-h-[44px] shrink-0 cursor-pointer rounded-full"
          aria-label="Start a group order for this restaurant"
        >
          {creating ? (
            <Loader2
              size={13}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Users size={13} aria-hidden="true" />
          )}
          {creating ? "Starting…" : "Group Order"}
        </Button>
        {error && (
          <p
            role="alert"
            className="w-full rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
          >
            {error}
          </p>
        )}
      </section>
    );
  }

  const merged = status === "MERGED";
  const locked = status === "LOCKED" || status === "CANCELLED";
  const expired = Boolean(group.groupOrder.isExpired);

  return (
    <section
      aria-label="Group order"
      className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-accent-tint)]/45 px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--color-bg-surface)] text-[var(--color-brand-primary)] shadow-[0_1px_2px_rgba(28,25,23,0.05)]"
          aria-hidden="true"
        >
          <Users size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-display text-sm font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
              Group Order
            </p>
            <Pill
              className={cn(
                "border",
                merged
                  ? "border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)] text-[var(--color-veg-green)]"
                  : isOpen
                  ? "border-[var(--color-brand-primary)]/25 bg-[var(--color-bg-surface)] text-[var(--color-brand-text)]"
                  : "border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]"
              )}
            >
              {merged ? "Merged" : locked ? status : expired ? "Expired" : "Open"}
            </Pill>
            <span className="font-mono text-[10px] font-semibold tabular-nums text-[var(--color-text-muted)]">
              {group.groupOrder.code}
            </span>
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] leading-tight text-[var(--color-text-muted)]">
            <span>{group.restaurant.name}</span>
            {isOpen && (
              <span className="inline-flex items-center gap-1">
                <span
                  className="status-pulse h-1.5 w-1.5 rounded-full bg-[var(--color-veg-green)]"
                  aria-hidden="true"
                />
                Live · refreshes every 3s
              </span>
            )}
            {expired && (
              <span className="inline-flex items-center gap-1 text-[var(--color-warn-text)]">
                <Clock size={10} aria-hidden="true" />
                2-hour window ended
              </span>
            )}
          </p>
        </div>
        <Pill className="shrink-0 border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)]">
          <span className="font-mono tabular-nums">{group.participantCount}</span>{" "}
          {group.participantCount === 1 ? "person" : "people"}
        </Pill>
      </div>

      {shareUrl && (
        <div className="mt-2.5">
          <label
            htmlFor="group-invite-link"
            className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--color-text-muted)]"
          >
            <Link2 size={11} aria-hidden="true" />
            Invite link
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id="group-invite-link"
              ref={linkInputRef}
              readOnly
              value={shareUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="min-h-[36px] max-md:min-h-[44px] min-w-0 flex-1 rounded-[var(--radius-button)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]"
            />
            <Button
              type="button"
              size="sm"
              variant={copied ? "outline" : "primary"}
              onClick={() => void copyInviteLink()}
              className="min-h-[36px] max-md:min-h-[44px] shrink-0 cursor-pointer rounded-[var(--radius-button)]"
              aria-label="Copy group order invite link"
            >
              {copied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              {copied ? "Copied!" : "Copy Invite Link"}
            </Button>
          </div>
          <div aria-live="polite" className="min-h-[1px]">
            {copied && (
              <p className="mt-1 text-[10px] font-medium text-[var(--color-veg-green)]">
                Invite link copied — send it to your friends.
              </p>
            )}
            {copyError && (
              <p className="mt-1 text-[10px] font-medium text-[var(--color-guardrail-text)]">
                {copyError}
              </p>
            )}
          </div>
        </div>
      )}

      {group.perPerson.length > 0 && (
        <div className="mt-2.5 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--color-text-muted)]">
            Per-person split
          </p>
          <ul className="mt-1.5 space-y-1">
            {group.perPerson.map((person) => (
              <li
                key={person.participantName}
                className="flex items-baseline justify-between gap-2 text-[11px]"
              >
                <span className="min-w-0 truncate text-[var(--color-text-secondary)]">
                  <span className="font-medium text-[var(--color-text-primary)]">
                    {person.participantName}
                  </span>
                  <span className="ml-1.5 text-[10px] text-[var(--color-text-muted)]">
                    {person.itemCount} item{person.itemCount === 1 ? "" : "s"}
                  </span>
                </span>
                <span className="shrink-0 font-mono font-semibold tabular-nums text-[var(--color-text-secondary)]">
                  {inr(person.subtotal)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-1.5 flex items-baseline justify-between gap-2 border-t border-[var(--color-border-subtle)] pt-1.5 text-[11px]">
            <span className="font-semibold text-[var(--color-text-primary)]">Group total</span>
            <span className="font-mono font-bold tabular-nums text-[var(--color-text-primary)]">
              {inr(group.grandTotal)}
            </span>
          </div>
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="mt-2 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
        >
          {error}
        </p>
      )}

      {mergeSummary && (
        <div className="mt-2.5 space-y-1.5 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-2">
          <p className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-veg-green)]">
            <CheckCircle2 size={12} aria-hidden="true" />
            Merged{" "}
            <span className="font-mono tabular-nums">{mergeSummary.mergedItems.length}</span>{" "}
            {mergeSummary.mergedItems.length === 1 ? "line" : "lines"} into your live cart
          </p>
          {mergeSummary.blockedItems.length > 0 && (
            <div className="rounded-[8px] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2 py-1.5">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-guardrail-text)]">
                <ShieldAlert size={12} aria-hidden="true" />
                Blocked{" "}
                <span className="font-mono tabular-nums">
                  {mergeSummary.blockedItems.length}
                </span>{" "}
                {mergeSummary.blockedItems.length === 1 ? "item" : "items"} for your profile
              </p>
              <ul className="mt-1 space-y-1">
                {mergeSummary.blockedItems.map((item) => (
                  <li
                    key={item.id}
                    className="text-[10px] leading-snug text-[var(--color-guardrail-text)]"
                  >
                    <span className="font-semibold">
                      {item.quantity} × {item.name}
                    </span>{" "}
                    ({item.participantName}): {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {mergeSummary.mergedItems.length === 0 &&
            mergeSummary.blockedItems.length === 0 && (
              <p className="flex items-start gap-1.5 text-[10px] leading-snug text-[var(--color-text-muted)]">
                <AlertTriangle size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                No dishes were added to the group order yet.
              </p>
            )}
          <p className="text-[10px] leading-snug text-[var(--color-text-muted)]">
            Preview and place the order from your cart as usual — address, allergen, and
            above-₹2,000 checks still apply.
          </p>
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {isOpen && (
          <Button
            type="button"
            size="sm"
            onClick={() => void mergeGroup()}
            disabled={merging || disabled}
            className="min-h-[36px] max-md:min-h-[44px] shrink-0 cursor-pointer rounded-[var(--radius-button)]"
            aria-label="Merge group order items into your live cart"
          >
            {merging ? (
              <Loader2
                size={13}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Users size={13} aria-hidden="true" />
            )}
            {merging ? "Merging…" : "Merge Group to Cart"}
          </Button>
        )}
        {isOpen && (
          <button
            type="button"
            onClick={() => {
              if (code) void fetchView(code);
            }}
            className="inline-flex min-h-[36px] max-md:min-h-[44px] cursor-pointer items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 text-[11px] font-medium text-[var(--color-text-secondary)] transition-colors duration-150 hover:bg-[var(--color-bg-subtle)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] motion-reduce:transition-none"
          >
            <RefreshCw size={11} aria-hidden="true" />
            Refresh
          </button>
        )}
        {(merged || locked || expired) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={resetGroup}
            disabled={creating}
            className="min-h-[36px] max-md:min-h-[44px] shrink-0 cursor-pointer rounded-full"
          >
            {merged ? "Start a new group order" : "Group order options"}
          </Button>
        )}
      </div>
    </section>
  );
}
