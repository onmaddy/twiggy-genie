import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const inrFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const numberFormatter = new Intl.NumberFormat("en-IN");

const dateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function inr(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return inrFormatter.format(Math.round(safe));
}

export function formatEta(minutes: number): string {
  const safe = Number.isFinite(minutes) ? minutes : 0;
  return `${numberFormatter.format(Math.max(0, Math.round(safe)))} min`;
}

export function formatDateTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return dateTimeFormatter.format(date);
}

export function formatDuration(ms: number): string {
  return `${numberFormatter.format(Math.round(ms))} ms`;
}

export function compactDuration(ms: number): string {
  const value = Math.max(0, Math.round(ms));
  if (value >= 1000) return `${(value / 1000).toFixed(1)}s`;
  return `${value}ms`;
}

/** Format a remaining countdown as m:ss (e.g. 5:00 or 0:42). */
export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
