"use client";

import * as React from "react";
import { CheckCircle2, Clock, Loader2, Radio, X, XCircle } from "lucide-react";
import { Button, Card, Pill } from "@/components/ui/primitives";
import { formatCountdown, formatEta, inr } from "@/lib/utils";
import { postWithIdempotency } from "@/lib/http-client";
import type { OrderCancelledInfo, OrderStreamStatus } from "@/lib/client-types";

const GRACE_CANCEL_WINDOW_MS = 60_000;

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
  createdAt,
  initialCancelled = false,
  onCancelled,
  onStatusChange,
  onDismiss,
}: {
  orderId: string;
  createdAt?: string;
  initialCancelled?: boolean;
  onCancelled?: (info: OrderCancelledInfo) => void;
  /** Fired on every live SSE status update (used for the header mini pill). */
  onStatusChange?: (status: OrderStreamStatus) => void;
  onDismiss?: () => void;
}) {
  const [status, setStatus] = React.useState<OrderStreamStatus | null>(null);
  const [cancelBusy, setCancelBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const mountAtRef = React.useRef(Date.now());
  const onCancelledRef = React.useRef(onCancelled);
  const onStatusChangeRef = React.useRef(onStatusChange);
  const notifiedCancelRef = React.useRef(false);

  const graceDeadline = React.useMemo(() => {
    const parsed = createdAt ? Date.parse(createdAt) : NaN;
    const base = Number.isFinite(parsed) ? parsed : mountAtRef.current;
    return base + GRACE_CANCEL_WINDOW_MS;
  }, [createdAt]);

  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  React.useEffect(() => {
    onCancelledRef.current = onCancelled;
  }, [onCancelled]);

  React.useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const notifyCancelled = React.useCallback(
    (info: OrderCancelledInfo) => {
      if (notifiedCancelRef.current) return;
      notifiedCancelRef.current = true;
      onCancelledRef.current?.(info);
    },
    []
  );

  React.useEffect(() => {
    if (initialCancelled) return;
    const source = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/stream`);
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === "cancelled") {
          setStatus((prev) => ({
            orderId: data.orderId ?? orderId,
            status: "CANCELLED",
            totalAmount: prev?.totalAmount ?? 0,
            etaMinutes: prev?.etaMinutes ?? 0,
            updatedAt:
              typeof data.updatedAt === "string" ? data.updatedAt : new Date().toISOString(),
          }));
          source.close();
          notifyCancelled({
            orderId,
            updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : undefined,
          });
          return;
        }
        if (data.type === "status") {
          const next = data as OrderStreamStatus;
          onStatusChangeRef.current?.(next);
          setStatus((prev) =>
            prev?.status === "CANCELLED" || prev?.status === "DELIVERED" ? prev : next
          );
          if (next.status === "CANCELLED") {
            source.close();
            notifyCancelled({
              orderId,
              totalAmount: next.totalAmount,
              etaMinutes: next.etaMinutes,
              updatedAt: next.updatedAt,
            });
          } else if (next.status === "DELIVERED") {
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
  }, [orderId, notifyCancelled, initialCancelled]);

  async function cancel() {
    if (cancelBusy) return;
    setCancelBusy(true);
    setError(null);
    try {
      const { res } = await postWithIdempotency(
        `/api/orders/${encodeURIComponent(orderId)}/cancel`,
        {},
        { scope: "cancel-order" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.message || "Could not cancel order.");
        return;
      }
      const order = data.order ?? {};
      const updatedAt =
        typeof order.updatedAt === "string" ? order.updatedAt : new Date().toISOString();
      setStatus((prev) => ({
        orderId: order.id ?? orderId,
        status: "CANCELLED",
        totalAmount: Number(order.totalAmount ?? prev?.totalAmount ?? 0),
        etaMinutes: Number(order.etaMinutes ?? prev?.etaMinutes ?? 0),
        updatedAt,
      }));
      notifyCancelled({
        orderId: order.id ?? orderId,
        totalAmount:
          order.totalAmount != null ? Number(order.totalAmount) : undefined,
        etaMinutes: order.etaMinutes != null ? Number(order.etaMinutes) : undefined,
        updatedAt,
      });
    } catch {
      setError("Network error while cancelling.");
    } finally {
      setCancelBusy(false);
    }
  }

  const current = status?.status ?? (initialCancelled ? "CANCELLED" : "PLACED");
  const isCancelled = current === "CANCELLED";
  const isDelivered = current === "DELIVERED";
  const isTerminal = isCancelled || isDelivered;
  const graceRemainingMs = Math.max(0, graceDeadline - now);
  const withinGrace = graceRemainingMs > 0;
  const canCancel =
    (current === "PLACED" || current === "ACCEPTED") && withinGrace;
  const cancelling = cancelBusy && !isCancelled;
  const stepIndex = STEPS.indexOf(current as (typeof STEPS)[number]);

  return (
    <Card className="overflow-hidden border-[var(--color-border-subtle)] shadow-[0_1px_2px_rgba(28,25,23,0.04),0_14px_32px_-24px_rgba(28,25,23,0.3)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3">
        <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]">
          <Radio
            size={15}
            className={isTerminal ? "text-[var(--color-text-muted)]" : "text-[var(--color-brand-primary)]"}
          />
        </span>
        <span className="font-display text-sm font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
          Live Order Tracker
        </span>
        {isCancelled ? (
          <Pill
            className="border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
            aria-live="polite"
          >
            <XCircle size={12} />
            Cancelled
          </Pill>
        ) : cancelling ? (
          <Pill
            className="border border-[var(--color-warn-border)]/50 bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]"
            aria-live="polite"
          >
            <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
            Cancelling...
          </Pill>
        ) : isDelivered ? (
          <Pill className="border border-[var(--color-veg-tint)] bg-[var(--color-veg-tint)] text-[var(--color-veg-green)]">
            <CheckCircle2 size={12} />
            Delivered
          </Pill>
        ) : (
          <Pill className="border border-[var(--color-bg-accent-tint)] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]">
            <span className="status-pulse h-1.5 w-1.5 rounded-full bg-[var(--color-brand-primary)]" />
            Live
          </Pill>
        )}
        <span className="ml-auto font-mono text-xs tabular-nums text-[var(--color-text-muted)]">
          {orderId.slice(0, 8)}…
        </span>
      </div>

      <div className="p-4">
        {isCancelled ? (
          <div
            className="flex items-start gap-2.5 rounded-[10px] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3 py-2.5"
            role="status"
          >
            <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-[var(--color-guardrail-text)]" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-[var(--color-guardrail-text)]">Order cancelled</p>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--color-text-secondary)]">
                No active order remains. Start a new order whenever you&apos;re ready.
              </p>
            </div>
            {onDismiss && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0 text-[var(--color-guardrail-text)]"
                onClick={onDismiss}
                aria-label="Dismiss cancelled order banner"
              >
                <X size={13} aria-hidden="true" />
                <span className="hidden sm:inline">Dismiss</span>
              </Button>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-5 gap-1.5">
              {STEPS.map((step, idx) => {
                const done = stepIndex >= idx;
                const isCurrent = current === step;
                return (
                  <div key={step} className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-1" aria-hidden="true">
                      <span
                        className={`h-2.5 w-2.5 shrink-0 rounded-full border-2 ${
                          done
                            ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)]"
                            : "border-[var(--color-border-strong)] bg-[var(--color-bg-surface)]"
                        } ${isCurrent ? "ring-4 ring-[var(--color-bg-accent-tint)]" : ""}`}
                      />
                      <span
                        className={`h-1 flex-1 rounded-full ${
                          done
                            ? "bg-[var(--color-brand-primary)]"
                            : "bg-[var(--color-border-subtle)]"
                        }`}
                      />
                    </div>
                    <span
                      className={`text-[10px] leading-tight ${
                        done
                          ? "font-semibold text-[var(--color-text-primary)]"
                          : "text-[var(--color-text-muted)]"
                      }`}
                    >
                      {LABELS[step]}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="mt-3.5 flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--color-bg-canvas)] px-2.5 py-1">
                Status
                <strong className="font-semibold text-[var(--color-text-primary)]">
                  {LABELS[current] ?? current}
                </strong>
              </span>
              {status && (
                <>
                  <span className="inline-flex items-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-1 font-mono tabular-nums">
                    Total {inr(status.totalAmount)}
                  </span>
                  <span className="inline-flex items-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-1 font-mono tabular-nums">
                    ETA {formatEta(status.etaMinutes)}
                  </span>
                </>
              )}
              {!isTerminal && (current === "PLACED" || current === "ACCEPTED") && withinGrace && (
                <span
                  role="timer"
                  aria-label={`Grace cancel window ${formatCountdown(graceRemainingMs)} remaining`}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums text-[var(--color-warn-text)]"
                >
                  <Clock size={11} aria-hidden="true" />
                  Grace cancel {formatCountdown(graceRemainingMs)}
                </span>
              )}
              {!isTerminal && (current === "PLACED" || current === "ACCEPTED") && !withinGrace && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-muted)]">
                  <Clock size={11} aria-hidden="true" />
                  Grace window ended
                </span>
              )}
              {canCancel && (
                <Button
                  size="sm"
                  variant="danger"
                  className="ml-auto rounded-full"
                  onClick={cancel}
                  disabled={cancelBusy}
                >
                  {cancelling ? (
                    <>
                      <Loader2 size={13} className="animate-spin motion-reduce:animate-none" />
                      Cancelling...
                    </>
                  ) : (
                    "Cancel order"
                  )}
                </Button>
              )}
            </div>
          </>
        )}

        {error && (
          <p role="alert" className="mt-2 text-xs text-[var(--color-guardrail-text)]">
            {error}
          </p>
        )}
      </div>
    </Card>
  );
}
