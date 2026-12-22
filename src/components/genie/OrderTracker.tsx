"use client";

import * as React from "react";
import { Radio } from "lucide-react";
import { Button, Card, Pill } from "@/components/ui/primitives";
import { formatEta, inr } from "@/lib/utils";
import type { OrderStreamStatus } from "@/lib/client-types";

const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
const LABELS: Record<string, string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export function OrderTracker({
  orderId,
  onCancelled,
}: {
  orderId: string;
  onCancelled?: () => void;
}) {
  const [status, setStatus] = React.useState<OrderStreamStatus | null>(null);
  const [cancelBusy, setCancelBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const source = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/stream`);
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === "status") {
          setStatus(data as OrderStreamStatus);
          if (data.status === "DELIVERED" || data.status === "CANCELLED") {
            source.close();
          }
        }
      } catch {
        // Ignore heartbeat / malformed events.
      }
    };
    source.onerror = () => {
      setError("Live updates paused. Reconnect by reloading.");
    };
    return () => source.close();
  }, [orderId]);

  async function cancel() {
    setCancelBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/cancel`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || "Could not cancel order.");
        return;
      }
      setStatus((prev) =>
        prev
          ? { ...prev, status: "CANCELLED", updatedAt: data.order.updatedAt }
          : {
              orderId,
              status: "CANCELLED",
              totalAmount: data.order.totalAmount,
              etaMinutes: data.order.etaMinutes,
              updatedAt: data.order.updatedAt,
            }
      );
      onCancelled?.();
    } catch {
      setError("Network error while cancelling.");
    } finally {
      setCancelBusy(false);
    }
  }

  const current = status?.status ?? "PLACED";
  const isTerminal = current === "DELIVERED" || current === "CANCELLED";
  const canCancel = current === "PLACED" || current === "ACCEPTED";
  const stepIndex = STEPS.indexOf(current as (typeof STEPS)[number]);

  return (
    <Card className="p-4">
      <div className="flex items-center gap-2">
        <Radio size={15} className={isTerminal ? "text-[var(--color-text-muted)]" : "text-[var(--color-brand-primary)]"} />
        <span className="font-display text-sm font-semibold text-[var(--color-text-primary)]">Live Order Tracker</span>
        {!isTerminal && (
          <Pill className="bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]">Live</Pill>
        )}
        <span className="ml-auto font-mono text-xs tabular-nums text-[var(--color-text-muted)]">
          {orderId.slice(0, 8)}…
        </span>
      </div>

      {current === "CANCELLED" ? (
        <p className="mt-3 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3 py-2 text-xs text-[var(--color-guardrail-text)]">
          Order cancelled.
        </p>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-5 gap-1.5">
            {STEPS.map((step, idx) => {
              const done = stepIndex >= idx;
              return (
                <div key={step} className="flex flex-col gap-1.5">
                  <div
                    className={`h-1.5 rounded-full ${
                      done ? "bg-[var(--color-brand-primary)]" : "bg-[var(--color-border-subtle)]"
                    }`}
                  />
                  <span
                    className={`text-[10px] leading-tight ${
                      done ? "font-medium text-[var(--color-text-primary)]" : "text-[var(--color-text-muted)]"
                    }`}
                  >
                    {LABELS[step]}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
            <span>Status: <strong className="text-[var(--color-text-primary)]">{LABELS[current] ?? current}</strong></span>
            {status && (
              <>
                <span className="font-mono tabular-nums">Total {inr(status.totalAmount)}</span>
                <span className="font-mono tabular-nums">ETA {formatEta(status.etaMinutes)}</span>
              </>
            )}
            {canCancel && (
              <Button size="sm" variant="danger" className="ml-auto" onClick={cancel} disabled={cancelBusy}>
                {cancelBusy ? "Cancelling…" : "Cancel order"}
              </Button>
            )}
          </div>
        </>
      )}

      {error && <p className="mt-2 text-xs text-[var(--color-guardrail-text)]">{error}</p>}
    </Card>
  );
}
