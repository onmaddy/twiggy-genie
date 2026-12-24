import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function inr(value: number): string {
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
}

export function formatEta(minutes: number): string {
  return `${Math.round(minutes).toLocaleString("en-IN")} min`;
}

export function formatDuration(ms: number): string {
  return `${Math.round(ms).toLocaleString("en-IN")} ms`;
}

export function compactDuration(ms: number): string {
  const value = Math.max(0, Math.round(ms));
  if (value >= 1000) return `${(value / 1000).toFixed(1)}s`;
  return `${value}ms`;
}
