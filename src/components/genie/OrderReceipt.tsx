"use client";

import { CheckCircle2, Clock, ReceiptText } from "lucide-react";
import { FssaiMark } from "./FssaiMark";
import { formatDateTime, formatEta, inr } from "@/lib/utils";
import type { PlacedOrderReceipt } from "@/lib/client-types";

/** Clean, grounded receipt summary for a successfully placed order. */
export function OrderReceiptCard({ receipt }: { receipt: PlacedOrderReceipt }) {
  const restaurant = receipt.restaurantName || receipt.restaurantId || "Restaurant";
  return (
    <section
      className="mt-2.5 rounded-[var(--radius-card)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-3.5 shadow-[0_1px_2px_rgba(28,25,23,0.04)]"
      aria-label="Order receipt"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-veg-green)]">
          <CheckCircle2 size={14} aria-hidden="true" />
          Order confirmed
        </span>
        <span className="ml-auto inline-flex items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
          <ReceiptText size={11} aria-hidden="true" />
          {formatDateTime(receipt.createdAt)}
        </span>
      </div>

      <dl className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-xs">
        <dt className="text-[var(--color-text-muted)]">Order ID</dt>
        <dd className="break-all font-mono text-[11px] tabular-nums text-[var(--color-text-primary)]">
          {receipt.orderId}
        </dd>
        <dt className="text-[var(--color-text-muted)]">Restaurant</dt>
        <dd className="min-w-0 font-medium text-[var(--color-text-primary)]">{restaurant}</dd>
        {receipt.etaMinutes != null && receipt.etaMinutes > 0 && (
          <>
            <dt className="text-[var(--color-text-muted)]">ETA</dt>
            <dd className="inline-flex items-center gap-1 font-mono tabular-nums text-[var(--color-text-secondary)]">
              <Clock size={11} aria-hidden="true" />
              {formatEta(receipt.etaMinutes)}
            </dd>
          </>
        )}
      </dl>

      {receipt.items.length > 0 && (
        <ul className="mt-2.5 space-y-1.5 border-t border-[var(--color-border-subtle)] pt-2.5 text-xs">
          {receipt.items.map((item, i) => (
            <li
              key={`${item.dishId || item.name}-${i}`}
              className="flex items-start justify-between gap-2"
            >
              <span className="flex min-w-0 items-start gap-1.5 text-[var(--color-text-secondary)]">
                {item.vegType && (
                  <span className="mt-0.5 shrink-0">
                    <FssaiMark
                      vegType={item.vegType}
                      jainFriendly={Boolean(item.jainFriendly)}
                    />
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block">{item.name}</span>
                  <span className="mt-0.5 block font-mono text-[10px] tabular-nums text-[var(--color-text-muted)]">
                    {inr(item.unitPrice)} × {item.quantity}
                  </span>
                </span>
              </span>
              <span className="shrink-0 font-mono tabular-nums text-[var(--color-text-primary)]">
                {inr(item.lineTotal)}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)] pt-2.5">
        <span className="text-xs font-semibold text-[var(--color-text-primary)]">
          Itemized total
        </span>
        <span className="font-mono text-base font-semibold tabular-nums text-[var(--color-text-primary)]">
          {inr(receipt.totalAmount)}
        </span>
      </div>
      <p className="mt-1 text-[10px] text-[var(--color-text-muted)]">
        Placed at {formatDateTime(receipt.createdAt)}
      </p>
    </section>
  );
}
