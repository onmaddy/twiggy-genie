"use client";

import * as React from "react";
import { Button, Drawer, Input, Label, Select } from "@/components/ui/primitives";
import {
  AddressFields,
  addressDraftHasAny,
  formatAddressDraft,
  parseAddress,
  validateAddressDraft,
  type AddressDraft,
} from "./AddressFields";
import { SUPPORTED_ALLERGENS, VALID_DIETS } from "@/lib/cities";
import { inr } from "@/lib/utils";
import type { UserProfile } from "@/lib/client-types";

export function ProfileDrawer({
  open,
  onClose,
  user,
  onUserChange,
  onLogout,
}: {
  open: boolean;
  onClose: () => void;
  user: UserProfile;
  onUserChange: (user: UserProfile) => void;
  onLogout: () => void;
}) {
  const [diet, setDiet] = React.useState(user.diet);
  const [allergens, setAllergens] = React.useState<string[]>(user.allergens);
  const [city, setCity] = React.useState(user.city);
  const [budget, setBudget] = React.useState(String(user.defaultBudget));
  const [addressDraft, setAddressDraft] = React.useState<AddressDraft>(() =>
    parseAddress(user.address)
  );
  const [addressError, setAddressError] = React.useState<string | null>(null);
  const [name, setName] = React.useState(user.name ?? "");
  const [status, setStatus] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    setDiet(user.diet);
    setAllergens(user.allergens);
    setCity(user.city);
    setBudget(String(user.defaultBudget));
    setAddressDraft(parseAddress(user.address));
    setAddressError(null);
    setName(user.name ?? "");
  }, [user]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setStatus(null);
    setAddressError(null);

    let formattedAddress = "";
    if (addressDraftHasAny(addressDraft)) {
      const validation = validateAddressDraft(addressDraft);
      if (validation) {
        setAddressError(validation);
        return;
      }
      formattedAddress = formatAddressDraft(addressDraft);
      if (!formattedAddress) {
        setAddressError("Enter both Flat/House and Street/Area for your delivery address.");
        return;
      }
    }

    setBusy(true);
    try {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          address: formattedAddress,
          city,
          diet,
          allergens,
          default_budget: Number(budget),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatus(data.message || "Could not save profile.");
        return;
      }
      onUserChange(data.user as UserProfile);
      setStatus("Profile saved. Guardrails updated immediately.");
    } catch {
      setStatus("Network error.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer open={open} onClose={onClose} title="Your profile">
      <p className="mb-5 text-xs text-[var(--color-text-muted)]">
        Changes apply to every Genie turn and to your cart compliance checks.
      </p>
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="p-name">Name</Label>
          <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="p-city">City</Label>
          <Select id="p-city" value={city} onChange={(e) => setCity(e.target.value)}>
            {["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"].map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </Select>
          <p className="mt-1 text-xs text-[var(--color-text-muted)] font-mono tabular-nums">
            lat {user.lat.toFixed(4)} · lng {user.lng.toFixed(4)}
          </p>
        </div>
        <div>
          <Label>Delivery address</Label>
          <AddressFields
            draft={addressDraft}
            onChange={setAddressDraft}
            disabled={busy}
            error={addressError}
          />
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            Saved as a single clean address used in order previews and receipts.
          </p>
        </div>
        <div>
          <Label htmlFor="p-diet">Diet</Label>
          <Select id="p-diet" value={diet} onChange={(e) => setDiet(e.target.value as UserProfile["diet"])}>
            {VALID_DIETS.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </Select>
        </div>
        <div>
          <Label>Allergens</Label>
          <div className="flex flex-wrap gap-2">
            {SUPPORTED_ALLERGENS.map((a) => {
              const selected = allergens.includes(a);
              return (
                <button
                  key={a}
                  type="button"
                  onClick={() =>
                    setAllergens((prev) => (selected ? prev.filter((x) => x !== a) : [...prev, a]))
                  }
                  className={`min-h-[36px] max-md:min-h-[44px] max-md:min-w-[44px] rounded-[var(--radius-pill)] border px-3 text-xs font-medium cursor-pointer ${
                    selected
                      ? "border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
                      : "border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)]"
                  }`}
                >
                  {a.replace("_", " ")}
                </button>
              );
            })}
          </div>
        </div>
        <div>
          <Label htmlFor="p-budget">Default budget</Label>
          <Input id="p-budget" type="number" min="0" value={budget} onChange={(e) => setBudget(e.target.value)} />
          <p className="mt-1 text-xs text-[var(--color-text-muted)] font-mono tabular-nums">{inr(Number(budget) || 0)}</p>
        </div>

        {status && <p className="text-xs text-[var(--color-text-secondary)]">{status}</p>}

        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? "Saving…" : "Save profile"}
        </Button>
      </form>

      <div className="mt-8 border-t border-[var(--color-border-subtle)] pt-4">
        <Button variant="outline" className="w-full" onClick={onLogout}>
          Log out
        </Button>
      </div>
    </Drawer>
  );
}
