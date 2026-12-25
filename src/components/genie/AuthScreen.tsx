"use client";

import * as React from "react";
import {
  AlertCircle,
  Eye,
  EyeOff,
  Loader2,
  LockKeyhole,
  LogIn,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Radio,
  UserPlus,
} from "lucide-react";
import { Button, Card, Input, Label, Select } from "@/components/ui/primitives";
import { SUPPORTED_ALLERGENS, VALID_DIETS } from "@/lib/cities";
import { inr } from "@/lib/utils";
import { postWithIdempotency } from "@/lib/http-client";
import type { UserProfile } from "@/lib/client-types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];

const HERO_PHOTOS = [
  { src: "/images/dishes/butter-chicken.jpg", className: "col-span-2 row-span-2" },
  { src: "/images/dishes/masala-dosa.jpg", className: "col-span-1 row-span-1" },
  { src: "/images/dishes/paneer-butter-masala.jpg", className: "col-span-1 row-span-1" },
  { src: "/images/dishes/hyderabadi-chicken-biryani.jpg", className: "col-span-1 row-span-1" },
  { src: "/images/dishes/chole-bhature.jpg", className: "col-span-1 row-span-1" },
  { src: "/images/dishes/gulab-jamun.jpg", className: "col-span-1 row-span-1" },
] as const;

const HERO_PILLS = [
  { label: "Diet & Allergen Guarded", Icon: ShieldCheck },
  { label: "Verified Live Cart", Icon: ShoppingBag },
  { label: "Real-time Order Tracking", Icon: Radio },
] as const;

function cleanServerMessage(data: Record<string, unknown>, status: number): string {
  const code = typeof data.error === "string" ? data.error : "";
  const message = typeof data.message === "string" ? data.message.trim() : "";

  switch (code) {
    case "email_exists":
      return "An account with this email already exists. Try signing in instead.";
    case "invalid_credentials":
      return "Incorrect email or password. Please try again.";
    case "invalid_email":
      return "Enter a valid email address, like you@example.com.";
    case "invalid_password":
      return "Use at least 8 characters for your password.";
    case "invalid_budget":
      return "Enter a valid default budget between ₹0 and ₹1,00,000.";
    case "invalid_city":
      return "Choose a city we currently deliver to.";
    case "invalid_diet":
      return "Choose a supported diet preference.";
    case "invalid_allergens":
      return "One of those allergens isn't supported. Please pick from the list.";
    default:
      break;
  }

  if (
    message &&
    message.length <= 160 &&
    !/zod|schema|typeerror|type cast|invalid input|expected\b|received\b|undefined/i.test(message)
  ) {
    return message;
  }
  if (status === 409) return "An account with this email already exists. Try signing in instead.";
  if (status === 401) return "Incorrect email or password. Please try again.";
  if (status >= 500) return "Our kitchen is briefly offline. Please try again in a moment.";
  return "We couldn't complete that request. Please try again.";
}

export function AuthScreen({ onAuth }: { onAuth: (user: UserProfile) => void }) {
  const [mode, setMode] = React.useState<"login" | "signup">("signup");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [showPassword, setShowPassword] = React.useState(false);
  const [name, setName] = React.useState("");
  const [city, setCity] = React.useState("Bengaluru");
  const [diet, setDiet] = React.useState("veg");
  const [allergens, setAllergens] = React.useState<string[]>([]);
  const [budget, setBudget] = React.useState("500");
  const [error, setError] = React.useState<string | null>(null);
  const [errorField, setErrorField] = React.useState<"email" | "password" | "budget" | null>(null);
  const [busy, setBusy] = React.useState(false);

  function switchMode(next: "login" | "signup") {
    if (busy || next === mode) return;
    setMode(next);
    setError(null);
    setErrorField(null);
    setShowPassword(false);
  }

  function fail(message: string, field: "email" | "password" | "budget" | null = null) {
    setError(message);
    setErrorField(field);
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setErrorField(null);

    const cleanEmail = email.trim().toLowerCase();
    if (mode === "signup" || mode === "login") setEmail(cleanEmail);
    if (!cleanEmail) {
      fail("Enter your email address.", "email");
      return;
    }
    if (!EMAIL_RE.test(cleanEmail)) {
      fail("Enter a valid email address, like you@example.com.", "email");
      return;
    }
    if (!password) {
      fail("Enter your password.", "password");
      return;
    }
    if (mode === "signup" && password.length < 8) {
      fail("Use at least 8 characters for your password.", "password");
      return;
    }

    let budgetValue = 500;
    if (mode === "signup") {
      const budgetRaw = budget.trim();
      budgetValue = budgetRaw === "" ? NaN : Number(budgetRaw);
      if (!Number.isFinite(budgetValue) || budgetValue < 0 || budgetValue > 100000) {
        fail("Enter a valid default budget between ₹0 and ₹1,00,000.", "budget");
        return;
      }
    }

    setBusy(true);
    try {
      const endpoint = mode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const payload =
        mode === "signup"
          ? {
              email: cleanEmail,
              password,
              name: name.trim(),
              city,
              diet,
              allergens,
              default_budget: Math.floor(budgetValue),
            }
          : { email: cleanEmail, password };
      const { res } = await postWithIdempotency(endpoint, payload, {
        scope: mode === "signup" ? "auth-signup" : "auth-login",
      });
      let data: Record<string, unknown> = {};
      try {
        const parsed: unknown = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON response; handled by status/fallback message below.
      }
      if (!res.ok) {
        fail(cleanServerMessage(data, res.status));
        return;
      }
      const nextUser = data.user;
      if (!nextUser || typeof nextUser !== "object" || typeof (nextUser as { id?: unknown }).id !== "string") {
        fail("We couldn't finish signing you in. Please try again.");
        return;
      }
      onAuth(nextUser as UserProfile);
    } catch {
      fail("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-[var(--color-bg-canvas)] lg:grid lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
      {/* Left panel (desktop) / top hero (mobile) */}
      <section
        className="relative isolate min-h-[330px] overflow-hidden bg-[var(--color-text-primary)] sm:min-h-[380px] lg:sticky lg:top-0 lg:flex lg:h-screen lg:min-h-0 lg:flex-col lg:justify-between"
        aria-label="Twiggy Genie highlights"
      >
        <div className="absolute inset-0 grid grid-cols-3 grid-rows-3 gap-1.5 p-1.5" aria-hidden="true">
          {HERO_PHOTOS.map((photo) => (
            <span
              key={photo.src}
              className={`relative block overflow-hidden rounded-[14px] bg-[var(--color-bg-subtle)] ${photo.className}`}
            >
              <img
                src={photo.src}
                alt=""
                loading="eager"
                decoding="async"
                draggable={false}
                className="h-full w-full object-cover"
              />
            </span>
          ))}
        </div>
        <div
          className="absolute inset-0 bg-[linear-gradient(180deg,rgba(28,25,23,0.74)_0%,rgba(28,25,23,0.38)_40%,rgba(28,25,23,0.88)_100%)]"
          aria-hidden="true"
        />
        <div
          className="absolute inset-0 bg-[linear-gradient(135deg,rgba(204,61,0,0.42)_0%,rgba(204,61,0,0.08)_48%,rgba(28,25,23,0.42)_100%)]"
          aria-hidden="true"
        />

        <div className="relative z-10 flex flex-1 flex-col justify-between p-5 sm:p-8 lg:p-10 xl:p-12">
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-[var(--color-brand-primary)] text-white shadow-[0_8px_20px_-10px_rgba(0,0,0,0.7)]"
              aria-hidden="true"
            >
              <Sparkles size={17} />
            </span>
            <span className="font-display text-lg font-bold tracking-tight text-white">
              Twiggy Genie
            </span>
          </div>

          <div className="mt-8 lg:mt-0">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-white sm:text-[11px]">
              <ShieldCheck size={12} aria-hidden="true" />
              Safe by default
            </span>
            <h1 className="mt-3 max-w-[13ch] font-display text-[2.1rem] font-bold leading-[1.04] tracking-tight text-white sm:text-5xl xl:text-[3.5rem]">
              Craving something great?
            </h1>
            <p className="mt-3 max-w-[40ch] text-[13px] leading-relaxed text-white/85 sm:text-[15px]">
              Tell Genie what you feel like eating. It finds safe dishes, guards every allergen,
              and tracks your order live.
            </p>
            <ul className="mt-4 flex flex-wrap gap-2 sm:mt-5">
              {HERO_PILLS.map(({ label, Icon }) => (
                <li
                  key={label}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-[#1C1917]/55 px-2.5 py-1.5 text-[11px] font-semibold leading-none text-white sm:px-3"
                >
                  <Icon size={12} className="shrink-0 text-[#FFD0BA]" aria-hidden="true" />
                  {label}
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-6 hidden items-center gap-2 text-[11px] text-white/70 lg:flex">
            <span className="h-1.5 w-1.5 rounded-full bg-[#4ADE80]" aria-hidden="true" />
            Live menus from Bengaluru, Mumbai, Delhi, Hyderabad, Chennai &amp; Pune
          </div>
        </div>
      </section>

      {/* Right panel (desktop) / bottom sheet (mobile) */}
      <section className="relative z-10 -mt-6 rounded-t-[26px] bg-[var(--color-bg-surface)] px-4 pb-9 pt-6 shadow-[0_-18px_40px_-30px_rgba(28,25,23,0.35)] sm:px-8 lg:m-0 lg:flex lg:items-center lg:justify-center lg:rounded-none lg:bg-[var(--color-bg-canvas)] lg:p-10 lg:shadow-none">
        <Card className="w-full max-w-[460px] rounded-[20px] border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] p-5 shadow-[0_1px_2px_rgba(28,25,23,0.04),0_28px_64px_-40px_rgba(28,25,23,0.36)] sm:p-8 lg:p-9">
          <div>
            <div className="flex items-center gap-2 lg:hidden">
              <span
                className="flex h-7 w-7 items-center justify-center rounded-[9px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
                aria-hidden="true"
              >
                <Sparkles size={14} />
              </span>
              <span className="font-display text-sm font-bold tracking-tight text-[var(--color-text-primary)]">
                Twiggy Genie
              </span>
            </div>
            <p className="mt-4 text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--color-brand-text)] lg:mt-0">
              {mode === "signup" ? "Join the table" : "Welcome back"}
            </p>
            <h2 className="mt-1.5 font-display text-[1.65rem] font-semibold leading-tight tracking-tight text-[var(--color-text-primary)] sm:text-3xl">
              {mode === "signup" ? "Create your account" : "Sign in to order"}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
              {mode === "signup"
                ? "Set your diet, allergens and budget once. Every dish is checked before it reaches your cart."
                : "Your saved diet, allergens and live cart are waiting for you."}
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Authentication mode"
            className="mt-5 grid grid-cols-2 gap-1 rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] p-1"
          >
            {(
              [
                { key: "login", label: "Sign in" },
                { key: "signup", label: "Create account" },
              ] as const
            ).map((tab) => {
              const active = mode === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={busy}
                  onClick={() => switchMode(tab.key)}
                  className={`min-h-[44px] rounded-[10px] px-3 text-sm font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] disabled:cursor-not-allowed disabled:opacity-60 max-md:min-h-[44px] cursor-pointer ${
                    active
                      ? "bg-[var(--color-bg-surface)] text-[var(--color-brand-text)] shadow-[0_1px_2px_rgba(28,25,23,0.08),0_6px_14px_-10px_rgba(28,25,23,0.25)]"
                      : "text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <form onSubmit={submit} noValidate className="mt-5 space-y-4">
            {mode === "signup" && (
              <>
                <div>
                  <Label htmlFor="auth-name">Name</Label>
                  <Input
                    id="auth-name"
                    name="name"
                    autoComplete="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Priya"
                    className="min-h-[42px] max-md:min-h-[46px]"
                  />
                </div>
                <div className="grid gap-3.5 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="auth-city">City</Label>
                    <Select
                      id="auth-city"
                      name="city"
                      autoComplete="address-level2"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      className="min-h-[42px] max-md:min-h-[46px]"
                    >
                      {CITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <Label htmlFor="auth-diet">Diet</Label>
                    <Select
                      id="auth-diet"
                      name="diet"
                      value={diet}
                      onChange={(e) => setDiet(e.target.value)}
                      className="min-h-[42px] max-md:min-h-[46px]"
                    >
                      {VALID_DIETS.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </Select>
                  </div>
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
                          aria-pressed={selected}
                          onClick={() =>
                            setAllergens((prev) =>
                              selected ? prev.filter((x) => x !== a) : [...prev, a]
                            )
                          }
                          className={`min-h-[38px] rounded-[var(--radius-pill)] border px-3 text-xs font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] max-md:min-h-[44px] max-md:min-w-[44px] ${
                            selected
                              ? "border-[var(--color-brand-primary)] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-text)]"
                              : "border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]"
                          }`}
                        >
                          {a.replace("_", " ")}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <Label htmlFor="auth-budget">Default budget</Label>
                  <div className="relative">
                    <span
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 font-mono text-sm text-[var(--color-text-muted)]"
                      aria-hidden="true"
                    >
                      ₹
                    </span>
                    <Input
                      id="auth-budget"
                      name="default_budget"
                      type="number"
                      inputMode="numeric"
                      min="0"
                      max="100000"
                      step="1"
                      value={budget}
                      onChange={(e) => setBudget(e.target.value)}
                      aria-invalid={errorField === "budget"}
                      className="min-h-[42px] pl-7 font-mono tabular-nums max-md:min-h-[46px]"
                    />
                  </div>
                  <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                    <span className="font-mono tabular-nums">{inr(Number(budget) || 0)}</span> per
                    order — you can change this anytime.
                  </p>
                </div>
              </>
            )}

            <div>
              <Label htmlFor="auth-email">Email</Label>
              <Input
                id="auth-email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errorField === "email") {
                    setError(null);
                    setErrorField(null);
                  }
                }}
                placeholder="you@example.com"
                aria-invalid={errorField === "email"}
                required
                className="min-h-[42px] max-md:min-h-[46px]"
              />
            </div>

            <div>
              <Label htmlFor="auth-password">Password</Label>
              <div className="relative">
                <Input
                  id="auth-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={mode === "signup" ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorField === "password") {
                      setError(null);
                      setErrorField(null);
                    }
                  }}
                  placeholder={
                    mode === "signup" ? "At least 8 characters" : "Your password"
                  }
                  aria-invalid={errorField === "password"}
                  aria-describedby={mode === "signup" ? "auth-password-hint" : undefined}
                  required
                  className="min-h-[42px] pr-12 max-md:min-h-[46px]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  aria-pressed={showPassword}
                  className="absolute right-0.5 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-[9px] text-[var(--color-text-muted)] transition-colors duration-150 hover:bg-[var(--color-bg-subtle)] hover:text-[var(--color-text-primary)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]"
                >
                  {showPassword ? (
                    <EyeOff size={17} aria-hidden="true" />
                  ) : (
                    <Eye size={17} aria-hidden="true" />
                  )}
                </button>
              </div>
              {mode === "signup" && (
                <p id="auth-password-hint" className="mt-1 text-xs text-[var(--color-text-muted)]">
                  Minimum 8 characters.
                </p>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[10px] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3 py-2.5 text-xs leading-relaxed text-[var(--color-guardrail-text)]"
              >
                <AlertCircle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            <Button
              type="submit"
              size="lg"
              className="min-h-[48px] w-full rounded-[10px] text-sm font-semibold shadow-[0_12px_26px_-14px_rgba(204,61,0,0.7)] active:translate-y-0"
              disabled={busy}
              aria-busy={busy}
            >
              {busy ? (
                <>
                  <Loader2
                    size={16}
                    className="animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  {mode === "signup" ? "Creating account…" : "Signing in…"}
                </>
              ) : mode === "signup" ? (
                <>
                  <UserPlus size={16} aria-hidden="true" />
                  Create account
                </>
              ) : (
                <>
                  <LogIn size={16} aria-hidden="true" />
                  Log in
                </>
              )}
            </Button>
          </form>

          <p className="mt-4 flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            <LockKeyhole size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
            Private by default: your cart, allergens and orders stay tied to your account.
          </p>
        </Card>
      </section>
    </main>
  );
}
