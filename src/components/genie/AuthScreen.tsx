"use client";

import * as React from "react";
import { Sparkles } from "lucide-react";
import { Button, Card, Input, Label, Select, Pill } from "@/components/ui/primitives";
import { SUPPORTED_ALLERGENS, VALID_DIETS } from "@/lib/cities";
import { inr } from "@/lib/utils";
import { postWithIdempotency } from "@/lib/http-client";
import type { UserProfile } from "@/lib/client-types";

export function AuthScreen({ onAuth }: { onAuth: (user: UserProfile) => void }) {
  const [mode, setMode] = React.useState<"login" | "signup">("signup");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [name, setName] = React.useState("");
  const [city, setCity] = React.useState("Bengaluru");
  const [diet, setDiet] = React.useState("veg");
  const [allergens, setAllergens] = React.useState<string[]>([]);
  const [budget, setBudget] = React.useState("500");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const endpoint = mode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const payload =
        mode === "signup"
          ? { email, password, name, city, diet, allergens, default_budget: Number(budget) }
          : { email, password };
      const { res } = await postWithIdempotency(endpoint, payload, {
        scope: mode === "signup" ? "auth-signup" : "auth-login",
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || "Authentication failed.");
        return;
      }
      onAuth(data.user as UserProfile);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <Card className="w-full max-w-[440px] p-7 shadow-[0_1px_2px_rgba(28,25,23,0.04),0_24px_60px_-36px_rgba(28,25,23,0.30)]">
        <div className="mb-6">
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
              aria-hidden="true"
            >
              <Sparkles size={15} />
            </span>
            <p className="text-xs font-semibold uppercase tracking-widest text-[var(--color-brand-text)]">
              Twiggy Genie
            </p>
          </div>
          <h1 className="mt-3 font-display text-3xl font-semibold tracking-tight text-[var(--color-text-primary)]">
            Food, handled safely.
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
            Diet-aware ordering with live guardrails and itemized confirmation.
          </p>
        </div>

        <div className="mb-5 flex gap-2" role="tablist">
          {(["signup", "login"] as const).map((m) => (
            <Button
              key={m}
              type="button"
              size="sm"
              variant={mode === m ? "primary" : "outline"}
              onClick={() => {
                setMode(m);
                setError(null);
              }}
            >
              {m === "signup" ? "Sign Up" : "Log In"}
            </Button>
          ))}
        </div>

        <form onSubmit={submit} className="space-y-4">
          {mode === "signup" && (
            <>
              <div>
                <Label htmlFor="auth-name">Name</Label>
                <Input id="auth-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Priya" />
              </div>
              <div>
                <Label htmlFor="auth-city">City</Label>
                <Select id="auth-city" value={city} onChange={(e) => setCity(e.target.value)}>
                  {["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="auth-diet">Diet</Label>
                <Select id="auth-diet" value={diet} onChange={(e) => setDiet(e.target.value)}>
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
                        className={`min-h-[36px] min-w-[44px] max-md:min-h-[44px] max-md:min-w-[44px] rounded-[var(--radius-pill)] border px-3 text-xs font-medium cursor-pointer ${
                          selected
                            ? "border-[var(--color-brand-primary)] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]"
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
                <Label htmlFor="auth-budget">Default budget (₹)</Label>
                <Input id="auth-budget" type="number" min="0" value={budget} onChange={(e) => setBudget(e.target.value)} />
                <p className="mt-1 text-xs text-[var(--color-text-muted)] font-mono tabular-nums">{inr(Number(budget) || 0)} per order</p>
              </div>
            </>
          )}
          <div>
            <Label htmlFor="auth-email">Email</Label>
            <Input id="auth-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          </div>
          <div>
            <Label htmlFor="auth-password">Password</Label>
            <Input
              id="auth-password"
              type="password"
              required
              minLength={mode === "signup" ? 8 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === "signup" ? "At least 8 characters" : "Your password"}
            />
          </div>

          {error && (
            <p className="rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3 py-2 text-xs text-[var(--color-guardrail-text)]">
              {error}
            </p>
          )}

          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Working…" : mode === "signup" ? "Create account" : "Log in"}
          </Button>
        </form>

        <div className="mt-5 flex flex-wrap gap-1.5 border-t border-[var(--color-border-subtle)] pt-4">
          <Pill className="bg-[var(--color-jain-tint)] text-[var(--color-jain-teal)]">Jain safe</Pill>
          <Pill className="bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]">Allergen blocks</Pill>
          <Pill className="bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]">₹2,000 confirm</Pill>
        </div>
      </Card>
    </main>
  );
}
