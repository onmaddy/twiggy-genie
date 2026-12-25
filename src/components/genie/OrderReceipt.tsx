"use client";

import { CheckCircle2, Clock, MapPin, ReceiptText } from "lucide-react";
import { FssaiMark } from "./FssaiMark";
import { formatDateTime, formatEta, inr } from "@/lib/utils";
import type { PlacedOrderReceipt } from "@/lib/client-types";

/** Clean, grounded receipt summary for a successfully placed order. */
export function OrderReceiptCard({ receipt }: { receipt: PlacedOrderReceipt }) {
  const restaurant = receipt.restaurantName || receipt.restaurantId || "Restaurant";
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

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)] pt-3">
          <span className="text-xs font-semibold text-[var(--color-text-primary)]">
            Itemized total
          </span>
          <span className="font-mono text-lg font-bold tabular-nums text-[var(--color-brand-text)]">
            {inr(receipt.totalAmount)}
          </span>
        </div>
        <p className="mt-1 text-[10px] text-[var(--color-text-muted)]">
          Placed at {formatDateTime(receipt.createdAt)} · Committed order values
        </p>
      </div>
    </section>
  );
}
