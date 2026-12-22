"use client";

import * as React from "react";
import { ChevronDown, ChevronRight, ShieldAlert, Check } from "lucide-react";
import { cn, formatDuration } from "@/lib/utils";
import type { ChatToolTrace } from "@/lib/client-types";

const GUARDRAIL_CODES = new Set([
  "ALLERGEN_VIOLATION",
  "DIET_VIOLATION",
  "RESTAURANT_CLOSED",
  "HIGH_VALUE_CONFIRMATION_REQUIRED",
  "MISSING_CONFIRMATION_ID",
  "INVALID_CONFIRMATION_ID",
  "CONFIRMATION_USED",
  "CONFIRMATION_EXPIRED",
  "CART_HASH_MISMATCH",
  "PREVIEW_GATE_VIOLATION",
  "CONFIRMATION_REQUIRED",
  "UNAUTHORIZED",
  "FORBIDDEN",
]);

export function ToolTracePill({ trace }: { trace: ChatToolTrace }) {
  const [open, setOpen] = React.useState(false);
  const isGuardrail = trace.isError && trace.errorCode && GUARDRAIL_CODES.has(trace.errorCode);

  return (
    <div
      className={cn(
        "rounded-[var(--radius-button)] border text-xs",
        isGuardrail
          ? "border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)]"
          : trace.isError
          ? "border-[var(--color-warn-border)] bg-[var(--color-warn-bg)]"
          : "border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)]"
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left min-h-[36px] max-md:min-h-[44px] cursor-pointer"
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {isGuardrail ? (
          <ShieldAlert size={14} className="shrink-0 text-[var(--color-guardrail-text)]" />
        ) : (
          <Check size={14} className="shrink-0 text-[var(--color-veg-green)]" />
        )}
        <span className="font-mono font-medium text-[var(--color-text-primary)]">{trace.name}</span>
        {trace.errorCode ? (
          <span
            className={cn(
              "rounded-[var(--radius-pill)] px-2 py-0.5 font-mono text-[10px] font-semibold",
              isGuardrail
                ? "bg-[var(--color-guardrail-text)] text-white"
                : "bg-[var(--color-warn-border)]/20 text-[var(--color-warn-text)]"
            )}
          >
            {trace.errorCode}
          </span>
        ) : null}
        <span className="ml-auto font-mono tabular-nums text-[var(--color-text-muted)]">
          {formatDuration(trace.durationMs)}
        </span>
      </button>
      {open && (
        <div className="border-t border-[var(--color-border-subtle)]/70 px-3 py-2">
          <p className="font-mono text-[11px] text-[var(--color-text-secondary)] break-all">{trace.argsSummary}</p>
          {trace.result !== undefined && (
            <p className="mt-1 font-mono text-[11px] text-[var(--color-text-muted)] break-all">
              {JSON.stringify(trace.result)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
