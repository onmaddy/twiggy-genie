"use client";

import * as React from "react";
import { Input, Label } from "@/components/ui/primitives";

export type AddressLabel = "Home" | "Work" | "Other";

export type AddressDraft = {
  label: AddressLabel;
  /** Flat / House / Building (required). */
  flat: string;
  /** Street / Area (required). */
  area: string;
  /** Optional nearby landmark. */
  landmark: string;
};

export const ADDRESS_LABELS: AddressLabel[] = ["Home", "Work", "Other"];
export const DELIVERY_ADDRESS_REQUIRED = "Delivery address required";

export function emptyAddressDraft(): AddressDraft {
  return { label: "Home", flat: "", area: "", landmark: "" };
}

/** Parse a saved single-string address (optionally label-prefixed) into fields. */
export function parseAddress(raw?: string | null): AddressDraft {
  const value = String(raw ?? "").trim();
  if (!value || value === DELIVERY_ADDRESS_REQUIRED || /address on file/i.test(value)) {
    return emptyAddressDraft();
  }
  let label: AddressLabel = "Home";
  let rest = value;
  const labelMatch = value.match(/^(Home|Work|Other)\s*(?:[:·\-–—]\s*)?(.*)$/i);
  if (labelMatch) {
    const candidate = labelMatch[1];
    if (candidate === "Home" || candidate === "Work" || candidate === "Other") {
      label = candidate;
    }
    rest = labelMatch[2].trim();
  }
  const parts = rest
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  let landmark = "";
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    const landmarkMatch = last.match(/^(?:near|opposite|opp\.?|beside|behind)\s+(.+)$/i);
    if (landmarkMatch) {
      landmark = landmarkMatch[1].trim();
      parts.pop();
    }
  }
  if (parts.length === 0) return { label, flat: "", area: "", landmark };
  if (parts.length === 1) {
    return { label, flat: parts[0], area: "", landmark };
  }
  return {
    label,
    flat: parts[0],
    area: parts.slice(1).join(", "),
    landmark,
  };
}

export function addressDraftHasAny(draft: AddressDraft): boolean {
  return Boolean(draft.flat.trim() || draft.area.trim() || draft.landmark.trim());
}

export function addressDraftIsComplete(draft: AddressDraft): boolean {
  return draft.flat.trim().length > 0 && draft.area.trim().length > 0;
}

export function validateAddressDraft(draft: AddressDraft): string | null {
  if (!draft.flat.trim() || !draft.area.trim()) {
    return "Enter both Flat/House and Street/Area for your delivery address.";
  }
  return null;
}

/** Format structured fields into a single clean address string. */
export function formatAddressDraft(draft: AddressDraft): string {
  const flat = draft.flat.replace(/\s+/g, " ").trim();
  const area = draft.area.replace(/\s+/g, " ").trim();
  const landmark = draft.landmark
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:near|opposite|opp\.?|beside|behind)\s+/i, "");
  if (!flat || !area) return "";
  return `${draft.label}: ${flat}, ${area}${landmark ? `, near ${landmark}` : ""}`;
}

export function AddressFields({
  draft,
  onChange,
  idPrefix,
  flatInputRef,
  disabled = false,
  error = null,
  autoFocusFlat = false,
}: {
  draft: AddressDraft;
  onChange: (next: AddressDraft) => void;
  idPrefix?: string;
  flatInputRef?: React.Ref<HTMLInputElement>;
  disabled?: boolean;
  error?: string | null;
  autoFocusFlat?: boolean;
}) {
  const generatedId = React.useId();
  const baseId = idPrefix || `addr-${generatedId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const flatId = `${baseId}-flat`;
  const areaId = `${baseId}-area`;
  const landmarkId = `${baseId}-landmark`;

  return (
    <div className="space-y-3">
      <div>
        <Label id={`${baseId}-label-label`}>Address label</Label>
        <div
          role="group"
          aria-labelledby={`${baseId}-label-label`}
          className="flex flex-wrap gap-1.5"
        >
          {ADDRESS_LABELS.map((label) => {
            const active = draft.label === label;
            return (
              <button
                key={label}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onChange({ ...draft, label })}
                className={`inline-flex min-h-[36px] max-md:min-h-[44px] cursor-pointer items-center justify-center rounded-full border px-3.5 text-xs font-semibold transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)] text-white shadow-[0_1px_2px_rgba(28,25,23,0.08)]"
                    : "border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-brand-primary)]/50 hover:bg-[var(--color-bg-accent-tint)] hover:text-[var(--color-brand-text)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        <div>
          <Label htmlFor={flatId}>
            Flat / House / Building <span aria-hidden="true">*</span>
          </Label>
          <Input
            ref={flatInputRef}
            id={flatId}
            value={draft.flat}
            autoFocus={autoFocusFlat}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, flat: e.target.value })}
            placeholder="Flat 402, Sunrise Residency"
            autoComplete="address-line1"
            required
            aria-required="true"
          />
        </div>
        <div>
          <Label htmlFor={areaId}>
            Street / Area <span aria-hidden="true">*</span>
          </Label>
          <Input
            id={areaId}
            value={draft.area}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, area: e.target.value })}
            placeholder="Wakad, Pune"
            autoComplete="address-line2"
            required
            aria-required="true"
          />
        </div>
      </div>

      <div>
        <Label htmlFor={landmarkId}>Landmark (optional)</Label>
        <Input
          id={landmarkId}
          value={draft.landmark}
          disabled={disabled}
          onChange={(e) => onChange({ ...draft, landmark: e.target.value })}
          placeholder="Near D-Mart"
          autoComplete="off"
        />
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--color-guardrail-text)]"
        >
          {error}
        </p>
      )}
    </div>
  );
}
