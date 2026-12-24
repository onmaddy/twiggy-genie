"use client";

import * as React from "react";
import { BadgeCheck, CheckCircle2, ChevronDown, ChevronRight, Plus, ShieldAlert } from "lucide-react";
import { Button, Pill } from "@/components/ui/primitives";
import { DishThumb } from "./DishThumb";
import { cn, compactDuration, formatEta, inr } from "@/lib/utils";
import { formatAllergenLabel } from "@/lib/ui/dishMedia";
import { FssaiMark } from "./FssaiMark";
import type { ChatToolTrace, DishRecommendation } from "@/lib/client-types";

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
  "PRIOR_MENU_CHECK_REQUIRED",
  "UNAUTHORIZED",
  "FORBIDDEN",
]);

const TOOL_LABELS: Record<string, string> = {
  search_restaurants: "Search",
  get_menu: "Menu",
  add_to_cart: "Add to cart",
  view_cart: "Cart",
  preview_order: "Preview",
  place_order: "Place order",
  track_order: "Track",
  cancel_order: "Cancel",
};

function truncateJson(value: unknown, maxChars = 1800): string {
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return "";
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n…`;
  } catch {
    return "";
  }
}

/** One compact summary pill for a turn's traces; raw calls stay collapsed. */
export function ToolTraceGroup({ traces }: { traces: ChatToolTrace[] }) {
  const [open, setOpen] = React.useState(false);
  const totalMs = traces.reduce((sum, t) => sum + (Number.isFinite(t.durationMs) ? t.durationMs : 0), 0);
  const errorCount = traces.filter((t) => t.isError).length;
  const guardrailHit = traces.some(
    (t) => t.isError && t.errorCode && GUARDRAIL_CODES.has(t.errorCode)
  );

  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`Tool traces summary: ${traces.length} call${traces.length === 1 ? "" : "s"}, ${compactDuration(totalMs)}`}
        className={cn(
          "inline-flex min-h-[36px] max-md:min-h-[44px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-left text-[11px] font-medium cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]",
          guardrailHit
            ? "border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
            : errorCount > 0
            ? "border-[var(--color-warn-border)]/50 bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]"
            : "border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]"
        )}
      >
        {open ? (
          <ChevronDown size={13} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} aria-hidden="true" />
        )}
        {guardrailHit || errorCount > 0 ? (
          <ShieldAlert size={12} aria-hidden="true" />
        ) : (
          <CheckCircle2 size={12} className="text-[var(--color-veg-green)]" aria-hidden="true" />
        )}
        <span className="text-[var(--color-text-primary)]">Traces</span>
        <span className="font-mono tabular-nums text-[var(--color-text-muted)]">
          · {compactDuration(totalMs)}
        </span>
        {traces.length > 1 && (
          <span className="font-mono tabular-nums text-[var(--color-text-muted)]">
            · {traces.length}
          </span>
        )}
        {errorCount > 0 && (
          <span className="rounded-[var(--radius-pill)] bg-[var(--color-guardrail-text)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
            {guardrailHit ? "guardrail" : `${errorCount} err`}
          </span>
        )}
      </button>
      {open && (
        <div className="mt-1.5 flex max-h-72 flex-col gap-2 overflow-y-auto rounded-[var(--radius-button)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-2">
          {traces.map((t, i) => (
            <ToolTracePill key={`${t.name}-${i}`} trace={t} defaultOpen />
          ))}
        </div>
      )}
    </div>
  );
}

export function ToolTracePill({
  trace,
  defaultOpen = false,
}: {
  trace: ChatToolTrace;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = React.useState(defaultOpen);
  const isGuardrail = Boolean(
    trace.isError && trace.errorCode && GUARDRAIL_CODES.has(trace.errorCode)
  );
  const label = TOOL_LABELS[trace.name] ?? trace.name;
  const resultText = React.useMemo(
    () => (trace.result !== undefined ? truncateJson(trace.result) : ""),
    [trace.result]
  );

  return (
    <div className={cn("text-xs", open ? "w-full" : "inline-block")}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${label} tool trace${trace.errorCode ? `, ${trace.errorCode}` : ""}`}
        className={cn(
          "inline-flex min-h-[36px] max-md:min-h-[44px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]",
          isGuardrail
            ? "border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
            : trace.isError
            ? "border-[var(--color-warn-border)]/50 bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]"
            : "border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]"
        )}
      >
        {open ? (
          <ChevronDown size={13} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} aria-hidden="true" />
        )}
        {isGuardrail ? (
          <ShieldAlert size={13} className="shrink-0" aria-hidden="true" />
        ) : trace.isError ? (
          <ShieldAlert size={13} className="shrink-0" aria-hidden="true" />
        ) : (
          <CheckCircle2
            size={13}
            className="shrink-0 text-[var(--color-veg-green)]"
            aria-hidden="true"
          />
        )}
        <span className="font-medium text-[var(--color-text-primary)]">{label}</span>
        <span className="hidden font-mono text-[10px] text-[var(--color-text-muted)] sm:inline">
          {trace.name}
        </span>
        {trace.errorCode ? (
          <span
            className={cn(
              "rounded-[var(--radius-pill)] px-1.5 py-0.5 font-mono text-[10px] font-semibold",
              isGuardrail
                ? "bg-[var(--color-guardrail-text)] text-white"
                : "bg-[var(--color-warn-border)]/20 text-[var(--color-warn-text)]"
            )}
          >
            {trace.errorCode}
          </span>
        ) : null}
        <span className="ml-1 inline-flex items-center gap-1 font-mono tabular-nums text-[var(--color-text-muted)]">
          {trace.durationMs > 0 ? compactDuration(trace.durationMs) : "0ms"}
        </span>
      </button>
      {open && (
        <div className="mt-1.5 w-full rounded-[var(--radius-button)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3 py-2 shadow-[0_1px_2px_rgba(28,25,23,0.03)]">
          <p className="font-mono text-[11px] leading-relaxed text-[var(--color-text-secondary)] break-words">
            {trace.argsSummary || `${trace.name}()`}
          </p>
          {resultText && (
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-button)] bg-[var(--color-bg-subtle)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              {resultText}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Compact grounded dish card from verified get_menu data. */
export function DishRecommendationCard({
  dish,
  profileAllergens,
  disabled,
  onAdd,
}: {
  dish: DishRecommendation;
  profileAllergens: string[];
  disabled?: boolean;
  onAdd: (dishName: string) => void;
}) {
  const spice = Math.max(0, Math.min(5, Math.round(dish.spiceLevel ?? 0)));
  const safeLabels = profileAllergens.slice(0, 2).map(formatAllergenLabel);

  return (
    <article className="flex items-center gap-3 rounded-[var(--radius-button)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-2.5 transition-[transform,border-color,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-[var(--color-border-strong)] hover:shadow-[0_4px_14px_-8px_rgba(28,25,23,0.22)] motion-reduce:transition-none motion-reduce:hover:translate-y-0">
      <DishThumb
        name={dish.name}
        className="h-16 w-16 border border-[var(--color-border-subtle)] sm:h-[68px] sm:w-[68px]"
        iconSize={22}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold leading-snug text-[var(--color-text-primary)]">
              {dish.name}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {dish.vegType && (
                <FssaiMark
                  vegType={dish.vegType}
                  jainFriendly={Boolean(dish.jainFriendly)}
                />
              )}
              {dish.allergens && dish.allergens.length > 0 ? (
                <Pill className="border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-1.5 py-0 text-[10px] text-[var(--color-text-secondary)]">
                  Contains {dish.allergens.slice(0, 2).map(formatAllergenLabel).join(", ")}
                </Pill>
              ) : null}
              {safeLabels.length > 0 ? (
                <Pill className="bg-[var(--color-veg-tint)] px-1.5 py-0 text-[10px] text-[var(--color-veg-green)]">
                  <BadgeCheck size={11} aria-hidden="true" />
                  No {safeLabels.join(", ")}
                </Pill>
              ) : null}
            </div>
          </div>
          {dish.price != null && (
            <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-[var(--color-text-primary)]">
              {inr(dish.price)}
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px]">
          {spice > 0 && (
            <span
              className="inline-flex items-center gap-1"
              aria-label={`Spice level ${spice} of 5`}
              title={`Spice level ${spice} of 5`}
            >
              <span className="flex items-center gap-[2px]" aria-hidden="true">
                {[1, 2, 3, 4, 5].map((level) => (
                  <span
                    key={level}
                    className={cn(
                      "h-1.5 w-2.5 rounded-full",
                      level <= spice
                        ? "bg-[var(--color-brand-primary)]"
                        : "bg-[var(--color-border-subtle)]"
                    )}
                  />
                ))}
              </span>
              <span className="font-mono tabular-nums text-[var(--color-text-muted)]">
                {spice}/5
              </span>
            </span>
          )}
          {dish.etaMinutes != null && dish.etaMinutes > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] px-2 py-0.5 font-mono tabular-nums text-[var(--color-text-secondary)]">
              ETA {formatEta(dish.etaMinutes)}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto border-[var(--color-brand-primary)]/30 bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)] hover:bg-[var(--color-bg-accent-tint)]/70"
            onClick={() => onAdd(dish.name)}
            disabled={disabled}
            aria-label={`Add ${dish.name} to cart`}
          >
            <Plus size={13} aria-hidden="true" />
            Add
          </Button>
        </div>
      </div>
    </article>
  );
}
