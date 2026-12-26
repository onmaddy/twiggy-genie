"use client";

import * as React from "react";
import { Check, CheckCircle2, Clock, Copy, MapPin, ReceiptText } from "lucide-react";
import { FssaiMark } from "./FssaiMark";
import { formatDateTime, formatEta, inr } from "@/lib/utils";
import { normalizeOrderPrefs, type OrderUiPrefs } from "@/lib/ui/orderPrefs";
import type { PlacedOrderReceipt } from "@/lib/client-types";

const DELIVERY_ADDRESS_REQUIRED = "Delivery address required";

function prefLines(prefs: OrderUiPrefs): string[] {
  const lines = [
    `Cutlery: ${prefs.cutlery ? "Send cutlery" : "Only if needed (not sent)"}`,
    `No-contact delivery: ${prefs.noContact ? "Leave at door" : "Not requested"}`,
    `Tip (UI only, not charged): ${inr(prefs.tip)}`,
  ];
  const note = prefs.note.replace(/\s+/g, " ").trim();
  if (note) lines.push(`Delivery note: ${note}`);
  return lines;
}

/** Clean, grounded receipt summary for a successfully placed order. */
export function OrderReceiptCard({
  receipt,
  deliveryAddress = null,
  prefs = null,
}: {
  receipt: PlacedOrderReceipt;
  deliveryAddress?: string | null;
  prefs?: OrderUiPrefs | null;
}) {
  const restaurant = receipt.restaurantName || receipt.restaurantId || "Restaurant";
  const address = deliveryAddress?.trim() || DELIVERY_ADDRESS_REQUIRED;
  const effectivePrefs = prefs ? normalizeOrderPrefs(prefs) : null;
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  function buildSummaryText(): string {
    const lines: string[] = [
      `Twiggy Genie order receipt`,
      `Order ID: ${receipt.orderId}`,
      `Restaurant: ${restaurant}`,
      `Status: ${receipt.status || "PLACED"}`,
      `Placed at: ${formatDateTime(receipt.createdAt)}`,
    ];
    if (receipt.etaMinutes != null && receipt.etaMinutes > 0) {
      lines.push(`ETA: ${formatEta(receipt.etaMinutes)}`);
    }
    lines.push(`Delivery address: ${address}`);
    if (receipt.items.length) {
      lines.push("Items:");
      for (const item of receipt.items) {
        lines.push(
          `  - ${item.quantity} × ${item.name} — ${inr(item.unitPrice)} each · ${inr(item.lineTotal)}`
        );
      }
    }
    lines.push(`Grand total: ${inr(receipt.totalAmount)}`);
    if (effectivePrefs) {
      lines.push("Delivery preferences (UI only — not added to committed total):");
      for (const line of prefLines(effectivePrefs)) lines.push(`  - ${line}`);
    }
    return lines.join("\n");
  }

  async function copySummary() {
    const text = buildSummaryText();
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand("copy");
        document.body.removeChild(textarea);
      } catch {
        ok = false;
      }
    }
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 2000);
  }

  return (
    <section
      className="rise-in mt-3 overflow-hidden rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] shadow-[0_1px_2px_rgba(28,25,23,0.04),0_14px_32px_-24px_rgba(28,25,23,0.3)]"
      aria-label="Order receipt"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)]/70 px-4 py-2.5">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-veg-green)]">
          <CheckCircle2 size={15} aria-hidden="true" />
          Order confirmed
        </span>
        <span className="ml-auto inline-flex items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
          <ReceiptText size={11} aria-hidden="true" />
          {formatDateTime(receipt.createdAt)}
        </span>
      </div>

      <div className="p-3.5 sm:p-4">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
          <dt className="text-[var(--color-text-muted)]">Order ID</dt>
          <dd className="break-all font-mono text-[11px] tabular-nums text-[var(--color-text-primary)]">
            {receipt.orderId}
          </dd>
          <dt className="text-[var(--color-text-muted)]">Restaurant</dt>
          <dd className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--color-text-primary)]">
            <MapPin size={12} className="shrink-0 text-[var(--color-brand-primary)]" aria-hidden="true" />
            <span className="truncate">{restaurant}</span>
          </dd>
          <dt className="text-[var(--color-text-muted)]">Deliver to</dt>
          <dd
            className={
              address === DELIVERY_ADDRESS_REQUIRED
                ? "font-medium text-[var(--color-warn-text)]"
                : "break-words text-[var(--color-text-secondary)]"
            }
          >
            {address}
          </dd>
          {receipt.etaMinutes != null && receipt.etaMinutes > 0 && (
            <>
              <dt className="text-[var(--color-text-muted)]">ETA</dt>
              <dd className="inline-flex w-fit items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2 py-0.5 font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
                <Clock size={11} aria-hidden="true" />
                {formatEta(receipt.etaMinutes)}
              </dd>
            </>
          )}
        </dl>

        {receipt.items.length > 0 && (
          <ul className="mt-3 space-y-2 border-t border-[var(--color-border-subtle)] pt-3 text-xs">
            {receipt.items.map((item, i) => (
              <li
                key={`${item.dishId || item.name}-${i}`}
                className="flex items-start justify-between gap-2"
              >
                <span className="flex min-w-0 items-start gap-2 text-[var(--color-text-secondary)]">
                  {item.vegType && (
                    <span className="mt-0.5 shrink-0">
                      <FssaiMark
                        vegType={item.vegType}
                        jainFriendly={Boolean(item.jainFriendly)}
                      />
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block font-medium text-[var(--color-text-primary)]">
                      {item.name}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
                      {inr(item.unitPrice)} × {item.quantity}
                    </span>
                  </span>
                </span>
                <span className="shrink-0 font-mono font-semibold tabular-nums text-[var(--color-text-primary)]">
                  {inr(item.lineTotal)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {effectivePrefs && (
          <div className="mt-3 border-t border-[var(--color-border-subtle)] pt-3">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-muted)]">
              Delivery preferences · UI only
            </p>
            <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
              <dt className="text-[var(--color-text-muted)]">Cutlery</dt>
              <dd className="text-[var(--color-text-secondary)]">
                {effectivePrefs.cutlery ? "Send cutlery" : "Only if needed"}
              </dd>
              <dt className="text-[var(--color-text-muted)]">No-contact</dt>
              <dd className="text-[var(--color-text-secondary)]">
                {effectivePrefs.noContact ? "Leave at door" : "Not requested"}
              </dd>
              <dt className="text-[var(--color-text-muted)]">Tip</dt>
              <dd className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                {inr(effectivePrefs.tip)}{" "}
                <span className="font-sans text-[10px] text-[var(--color-text-muted)]">
                  (not charged · not in committed total)
                </span>
              </dd>
              {effectivePrefs.note.trim() && (
                <>
                  <dt className="text-[var(--color-text-muted)]">Note</dt>
                  <dd className="break-words text-[var(--color-text-secondary)]">
                    {effectivePrefs.note.trim()}
                  </dd>
                </>
              )}
            </dl>
          </div>
        )}

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)] pt-3">
          <span className="text-xs font-semibold text-[var(--color-text-primary)]">
            Itemized total (committed)
          </span>
          <span className="font-mono text-lg font-bold tabular-nums text-[var(--color-brand-text)]">
            {inr(receipt.totalAmount)}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] text-[var(--color-text-muted)]">
            Placed at {formatDateTime(receipt.createdAt)} · Committed order values
          </p>
          <button
            type="button"
            onClick={() => void copySummary()}
            aria-label={copied ? "Copied order summary" : "Copy order summary"}
            className="inline-flex min-h-[36px] max-md:min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] px-3 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-brand-primary)]/50 hover:bg-[var(--color-bg-accent-tint)] hover:text-[var(--color-brand-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] motion-reduce:transition-none"
          >
            {copied ? (
              <Check size={12} className="text-[var(--color-veg-green)]" aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
            <span aria-live="polite">{copied ? "Copied!" : "Copy Summary"}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
