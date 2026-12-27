"use client";

import * as React from "react";
import {
  ChevronRight,
  Clock,
  Code2,
  Flame,
  IndianRupee,
  Leaf,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  ShieldCheck,
  Soup,
  Sparkles,
  Square,
  UtensilsCrossed,
  Volume2,
  VolumeX,
} from "lucide-react";
import { Button, Card, Input } from "@/components/ui/primitives";
import { DishRecommendationCard, PairingCard, ToolTraceGroup } from "./ToolTrace";
import { OrderTracker } from "./OrderTracker";
import { OrderReceiptCard } from "./OrderReceipt";
import { postWithIdempotency } from "@/lib/http-client";
import { inr } from "@/lib/utils";
import type { OrderUiPrefs } from "@/lib/ui/orderPrefs";
import {
  isConfirmReplyText,
  isHighValueConfirmReplyText,
  isZeroResultMessage,
  receiptFromTrace,
} from "@/lib/ui/orderTrace";
import type {
  CartState,
  ChatMessage,
  ChatToolTrace,
  DishRecommendation,
  OrderCancelledInfo,
  OrderPreview,
  OrderRecord,
  PlacedOrderReceipt,
  PriorTurnHint,
} from "@/lib/client-types";

export type ReceiptDisplayMeta = {
  prefs: OrderUiPrefs;
  deliveryAddress: string | null;
};

const TOOL_PHASES: Record<string, string> = {
  search_restaurants: "Searching restaurants…",
  get_menu: "Reading the menu…",
  view_cart: "Checking your cart…",
  add_to_cart: "Updating your cart…",
  preview_order: "Preparing your preview…",
  place_order: "Placing your order…",
  track_order: "Tracking your order…",
  cancel_order: "Cancelling...",
};

const INLINE_TOKEN_RE =
  /(\*\*[^*]+\*\*|`[^`]+`|\bETA\s+\d+\s*(?:min|mins|minutes?)\b|\b\d+\s*(?:min|mins|minutes?)\s+ETA\b|\bspice\s+level\s+[1-5]\b|₹[\d,]+(?:\.\d+)?)/gi;

let earconContext: AudioContext | null = null;

/**
 * Create/resume the shared Web Audio context from a real user gesture only
 * (autoplay policy). Safe to call repeatedly; fails silently everywhere.
 */
function unlockEarcon() {
  if (typeof window === "undefined") return;
  try {
    const w = window as typeof window & { webkitAudioContext?: typeof AudioContext };
    const Ctor = w.AudioContext || w.webkitAudioContext;
    if (!Ctor) return;
    if (!earconContext) earconContext = new Ctor();
    if (earconContext.state === "suspended") void earconContext.resume?.();
  } catch {
    // Audio unavailable — fail silently.
  }
}

/**
 * Subtle synthesized earcon cues (no audio files / no external assets).
 * - `listen`: soft mic-open tone (played on the mic click gesture)
 * - `success`: gentle two-note chime when place_order confirms
 * - `alert`: subtle low tap when a guarded action is blocked/rejected
 * - `cue`: soft cue before a spoken reply
 * Context creation/resume only happens on a user gesture; callers also gate
 * playback on the user's mute setting (speakReplies).
 */
function playEarcon(
  kind: "cue" | "listen" | "success" | "alert",
  opts?: { gesture?: boolean }
) {
  if (typeof window === "undefined") return;
  try {
    const w = window as typeof window & { webkitAudioContext?: typeof AudioContext };
    const Ctor = w.AudioContext || w.webkitAudioContext;
    if (!Ctor) return;
    if (!earconContext) {
      if (!opts?.gesture) return;
      earconContext = new Ctor();
    }
    const ctx = earconContext;
    if (ctx.state === "suspended") {
      if (!opts?.gesture) return;
      void ctx.resume?.();
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime;
    const base = kind === "alert" ? 300 : kind === "success" ? 820 : kind === "listen" ? 620 : 700;
    osc.type = "sine";
    osc.frequency.setValueAtTime(base, start);
    if (kind === "success") osc.frequency.setValueAtTime(1120, start + 0.09);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.03, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + (kind === "success" ? 0.2 : 0.12));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.22);
  } catch {
    // Audio unavailable — fail silently.
  }
}

/** One short spoken sentence for concise TTS replies. */
function conciseSpokenSentence(content: string): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  const firstSentence = plain.match(/^(.{1,150}?[.!?।](?:\s|$))/)?.[1] ?? plain.slice(0, 150);
  return firstSentence.trim();
}

function receiptForMessage(m: ChatMessage): PlacedOrderReceipt | null {
  const traces = m.traces ?? [];
  for (let i = traces.length - 1; i >= 0; i--) {
    const trace = traces[i];
    if (trace.name !== "place_order" || trace.isError) continue;
    const receipt = receiptFromTrace(trace);
    if (receipt) return receipt;
  }
  return null;
}

/** Safe lightweight Markdown + inline chips: **bold**, `code`, price, spice, ETA. */
function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(INLINE_TOKEN_RE);
  return parts.map((part, i) => {
    if (!part) return null;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={i} className="font-display font-semibold text-[var(--color-text-primary)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={i}
          className="rounded bg-[var(--color-bg-subtle)] px-1 py-0.5 font-mono text-[0.85em] text-[var(--color-text-primary)]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("₹")) {
      return (
        <span
          key={i}
          className="font-medium tabular-nums text-[var(--color-brand-text)]"
        >
          {part}
        </span>
      );
    }
    if (/^(?:ETA\s+\d+|\d+\s*(?:min|mins|minutes?)\s+ETA)/i.test(part)) {
      return (
        <span
          key={i}
          className="mx-0.5 inline-flex items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] px-2 py-0.5 align-baseline font-mono text-[0.78em] tabular-nums text-[var(--color-text-secondary)]"
        >
          <Clock size={10} aria-hidden="true" />
          {part}
        </span>
      );
    }
    if (/^spice\s+level\s+[1-5]$/i.test(part)) {
      return (
        <span
          key={i}
          className="mx-0.5 inline-flex items-center gap-1 rounded-full bg-[var(--color-warn-bg)] px-2 py-0.5 align-baseline text-[0.78em] font-medium text-[var(--color-warn-text)]"
        >
          <Flame size={10} aria-hidden="true" />
          {part}
        </span>
      );
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

function renderMarkdown(content: string): React.ReactNode {
  const blocks: React.ReactNode[] = [];
  let bullets: string[] = [];
  let paragraph: string[] = [];

  const flushBullets = () => {
    if (!bullets.length) return;
    const items = bullets;
    bullets = [];
    blocks.push(
      <ul
        key={`ul-${blocks.length}`}
        className="list-disc space-y-1.5 pl-4 marker:text-[var(--color-brand-primary)]"
      >
        {items.map((line, i) => (
          <li key={i} className="pl-0.5 leading-relaxed">
            {renderInline(line)}
          </li>
        ))}
      </ul>
    );
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const lines = paragraph;
    paragraph = [];
    blocks.push(
      <p key={`p-${blocks.length}`} className="whitespace-pre-wrap leading-relaxed">
        {renderInline(lines.join("\n"))}
      </p>
    );
  };

  for (const line of content.split("\n")) {
    const match = line.match(/^\s*[-*]\s+(.+)$/);
    if (match) {
      flushParagraph();
      bullets.push(match[1]);
    } else {
      flushBullets();
      paragraph.push(line);
    }
  }
  flushBullets();
  flushParagraph();
  return <div className="space-y-2">{blocks}</div>;
}

function cleanContextText(value: unknown, maxChars = 80): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<\/?untrusted_catalog_text>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Client mirror of the server base-dish slug (variant suffixes removed). */
function baseDishSlugClient(name: unknown): string {
  return String(name ?? "")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract an explicit ₹ budget cap from the user's query, if any. */
function extractBudgetCap(text: string): number | null {
  const raw = String(text ?? "");
  const patterns = [
    /(?:₹|\brs\.?\b|\binr\b)\s*([\d,]+)/i,
    /\b(?:under|below|less\s+than|upto|up\s*to|within|max(?:imum)?|budget(?:\s+of)?|around)\s*(?:₹|rs\.?|inr)?\s*([\d,]+)(?!\s*(?:min|mins|minutes?|km|hrs?|hours?))\b/i,
    /\b([\d,]+)\s*(?:rs\.?|rupees?|inr)\b/i,
  ];
  for (const re of patterns) {
    const match = raw.match(re);
    if (!match) continue;
    const n = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n >= 10 && n <= 100_000) return Math.round(n);
  }
  return null;
}

/**
 * Constraint-preserving zero-result recovery prompts. They keep the user's
 * explicit budget cap (when present) and only invite budget-safe alternative
 * discovery — never asking to drop diet or allergen protections.
 */
function recoveryPromptsForText(text: string): string[] {
  const cap = extractBudgetCap(text);
  const under = cap != null ? ` under ₹${cap.toLocaleString("en-IN")}` : "";
  return [
    `Show safe options${under}`,
    `Suggest another safe cuisine${under}`,
    `Show other open restaurants${under}`,
  ];
}

const RECOVERY_LABELS = ["Safe options", "Another cuisine", "Other restaurants"];

/** Appetite-triggering launcher chips backed by local dish photos. */
const CRAVING_CHIPS = [
  { label: "Spicy Veg", prompt: "Spicy veg under ₹400", img: "/images/dishes/chilli-paneer.jpg" },
  { label: "Non-Veg Picks", prompt: "Top non-veg picks", img: "/images/dishes/butter-chicken.jpg" },
  { label: "Jain Friendly", prompt: "Jain friendly meal ideas", img: "/images/dishes/veg-thali.jpg" },
  { label: "Under ₹300", prompt: "Dinner under ₹300", img: "/images/dishes/masala-dosa.jpg" },
  { label: "Biryani", prompt: "Biryani recommendations", img: "/images/dishes/hyderabadi-chicken-biryani.jpg" },
] as const;

const STARTER_CARDS = [
  {
    title: "Spicy veg under ₹400",
    subtitle: "Teekha veg-only picks that stay inside your budget",
    prompt: "Spicy veg under ₹400",
    Icon: Flame,
  },
  {
    title: "Light Jain lunch",
    subtitle: "Jain-safe, gentle and quick to arrive",
    prompt: "Light Jain lunch",
    Icon: Leaf,
  },
  {
    title: "Order my usual",
    subtitle: "Reorder safe favourites from your history",
    prompt: "Order my usual",
    Icon: RotateCcw,
  },
  {
    title: "Weather-based picks",
    subtitle: "Something warm for today's IST weather",
    prompt: "Is weather ke liye kuch suggest karo",
    Icon: Soup,
  },
] as const;

/** Extract prior-turn menu context from the last completed assistant traces. */
function buildPriorTurnHint(list: ChatMessage[]): PriorTurnHint | undefined {
  let assistantIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (
      m.role === "assistant" &&
      m.content.trim() &&
      (m.status === undefined || m.status === "done")
    ) {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return undefined;
  const message = list[assistantIdx];
  let restaurantId: string | undefined;
  let restaurantName: string | undefined;
  const dishNames: string[] = [];
  let recommendedDishNames: string[] = [];
  let fallbackRestaurantId: string | undefined;
  const traces = message.traces ?? [];
  const messageText = message.content.toLowerCase();
  for (let i = traces.length - 1; i >= 0; i--) {
    const trace = traces[i];
    if (trace.name !== "get_menu" || trace.isError) continue;
    const ctx = trace.context;
    if (ctx?.restaurantId) {
      restaurantId = ctx.restaurantId;
      restaurantName = cleanContextText(ctx.restaurantName);
      for (const name of ctx.dishNames ?? []) {
        const cleaned = cleanContextText(name);
        if (cleaned) dishNames.push(cleaned);
      }
      // Match the UI card selection (mentioned dishes first, then trace order,
      // capped at 3 cards) so "add this three in cart" resolves exactly the
      // recommendation cards the user is looking at.
      const seenDishIds = new Set<string>();
      const seenDishSlugs = new Set<string>();
      const uniqueRecs = (trace.recommendations ?? []).filter((dish) => {
        const id = typeof dish?.id === "string" ? dish.id.trim() : "";
        if (!id || seenDishIds.has(id)) return false;
        const slug = baseDishSlugClient(dish.name);
        if (slug && seenDishSlugs.has(slug)) return false;
        seenDishIds.add(id);
        if (slug) seenDishSlugs.add(slug);
        return true;
      });
      recommendedDishNames = uniqueRecs
        .map((dish, idx) => ({
          dish,
          idx,
          mentioned: messageText.includes(String(dish.name ?? "").toLowerCase()) ? 1 : 0,
        }))
        .sort((a, b) => b.mentioned - a.mentioned || a.idx - b.idx)
        .slice(0, 3)
        .map((entry) => cleanContextText(entry.dish.name))
        .filter(Boolean);
      break;
    }
    // Memoized/duplicate get_menu traces may omit context; remember the
    // restaurant id but keep scanning for an earlier trace with full context.
    const fromArgs = /restaurantId="([^"]+)"/.exec(trace.argsSummary)?.[1];
    if (fromArgs && !fallbackRestaurantId) fallbackRestaurantId = fromArgs;
  }
  if (!restaurantId && fallbackRestaurantId) restaurantId = fallbackRestaurantId;
  const pendingMealWeight =
    message.pendingClarification?.kind === "meal_weight"
      ? {
          kind: "meal_weight" as const,
          ...(message.pendingClarification.originalText
            ? {
                originalText: message.pendingClarification.originalText
                  .replace(/[\u0000-\u001f\u007f]/g, " ")
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 220),
              }
            : {}),
        }
      : undefined;
  if (!restaurantId) {
    if (!pendingMealWeight) return undefined;
    return {
      assistantText: message.content.trim().slice(0, 600),
      pendingMealWeight,
    };
  }
  return {
    restaurantId,
    ...(restaurantName ? { restaurantName } : {}),
    dishNames: [...new Set(dishNames)].slice(0, 30),
    ...(recommendedDishNames.length
      ? { recommendedDishNames: [...new Set(recommendedDishNames)] }
      : {}),
    assistantText: message.content.trim().slice(0, 600),
    ...(pendingMealWeight ? { pendingMealWeight } : {}),
  };
}

/** Latest verified get_menu safe recommendations for a completed assistant turn. */
function recommendationsForMessage(
  m: ChatMessage
): {
  items: DishRecommendation[];
  restaurantName?: string;
  scope?: "meal_weight";
  weight?: "light" | "heavy";
} | null {
  const traces = m.traces ?? [];
  for (let i = traces.length - 1; i >= 0; i--) {
    const trace = traces[i];
    if (trace.name !== "get_menu" || trace.isError) continue;
    const recs = trace.recommendations ?? [];
    if (!recs.length) continue;
    if (trace.recommendationScope === "meal_weight") {
      // Clarified Light/Heavy results are already canonicalized per
      // (restaurant, base dish) server-side. Show ALL of them (deduped only
      // by real dish id) — never truncate to 3 cards or collapse across
      // restaurants.
      const seenIds = new Set<string>();
      const items = recs.filter((dish) => {
        const id = typeof dish?.id === "string" ? dish.id.trim() : "";
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
      });
      if (!items.length) continue;
      return {
        items,
        scope: "meal_weight",
        ...(trace.recommendationWeight
          ? { weight: trace.recommendationWeight }
          : {}),
      };
    }
    // Deduplicate by dishId AND base-dish slug so variants of the same dish
    // never fill the primary cards.
    const seenDishIds = new Set<string>();
    const seenDishSlugs = new Set<string>();
    const uniqueRecs = recs.filter((dish) => {
      const id = typeof dish?.id === "string" ? dish.id.trim() : "";
      if (!id || seenDishIds.has(id)) return false;
      const slug = baseDishSlugClient(dish.name);
      if (slug && seenDishSlugs.has(slug)) return false;
      seenDishIds.add(id);
      if (slug) seenDishSlugs.add(slug);
      return true;
    });
    if (!uniqueRecs.length) continue;
    const text = m.content.toLowerCase();
    const ranked = uniqueRecs
      .map((dish, idx) => ({
        dish,
        idx,
        mentioned: text.includes(dish.name.toLowerCase()) ? 1 : 0,
      }))
      .sort((a, b) => b.mentioned - a.mentioned || a.idx - b.idx)
      .slice(0, 3)
      .map((x) => x.dish);
    return { items: ranked, restaurantName: trace.context?.restaurantName };
  }
  return null;
}

/**
 * Safe accompaniment cards attached ONLY to successful add_to_cart traces.
 * Kept separate from primary recommendations so follow-up "add these" hints
 * only resolve primary verified picks.
 */
function pairingsForMessage(m: ChatMessage): DishRecommendation[] {
  if (m.role !== "assistant") return [];
  const traces = m.traces ?? [];
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  const out: DishRecommendation[] = [];
  for (const trace of traces) {
    if (trace.name !== "add_to_cart" || trace.isError) continue;
    for (const dish of trace.pairings ?? []) {
      const id = typeof dish?.id === "string" ? dish.id.trim() : "";
      if (!id || seenIds.has(id)) continue;
      const slug = baseDishSlugClient(dish.name);
      if (slug && seenSlugs.has(slug)) continue;
      seenIds.add(id);
      if (slug) seenSlugs.add(slug);
      out.push(dish);
      if (out.length >= 2) return out;
    }
  }
  return out;
}

export type ChatPanelHandle = {
  sendMessage: (text: string) => void;
};

export const ChatPanel = React.forwardRef<
  ChatPanelHandle,
  {
    messages: ChatMessage[];
    setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
    streaming: boolean;
    setStreaming: React.Dispatch<React.SetStateAction<boolean>>;
    onToolComplete: (trace: ChatToolTrace) => void;
    onOrderCancelled?: (info: OrderCancelledInfo) => void;
    cart?: CartState | null;
    activePreview?: OrderPreview | null;
    confirming?: boolean;
    onAddDish?: (dishId: string) => Promise<{ ok: boolean; error?: string }>;
    onSetQuantity?: (
      dishId: string,
      quantity: number
    ) => Promise<{ ok: boolean; error?: string }>;
    onRemoveItem?: (dishId: string) => Promise<{ ok: boolean; error?: string }>;
    onConfirmReply?: (text: string) => Promise<void> | void;
    /** Recent orders from /api/orders for the 1-tap Order Again strip. */
    orders?: OrderRecord[];
    /** Saved delivery address fallback (used on receipts). */
    deliveryAddress?: string | null;
    /** UI-only preferences echoed on receipts (never sent to backend/LLM). */
    orderPrefs?: OrderUiPrefs | null;
    /** Per-order pref/address snapshots captured when an order is placed. */
    receiptMeta?: Record<string, ReceiptDisplayMeta>;
  }
>(function ChatPanel(
  {
    messages,
    setMessages,
    streaming,
    setStreaming,
    onToolComplete,
    onOrderCancelled,
    cart = null,
    activePreview = null,
    confirming = false,
    onAddDish,
    onSetQuantity,
    onRemoveItem,
    onConfirmReply,
    orders = [],
    deliveryAddress = null,
    orderPrefs = null,
    receiptMeta,
  },
  ref
) {
  const [draft, setDraft] = React.useState("");
  const [listening, setListening] = React.useState(false);
  const [speakReplies, setSpeakReplies] = React.useState(false);
  const speakRepliesRef = React.useRef(false);
  const [speechSupported, setSpeechSupported] = React.useState(false);
  const [ttsSupported, setTtsSupported] = React.useState(false);
  const [showTraces, setShowTraces] = React.useState(false);
  const [phase, setPhase] = React.useState<string | null>(null);
  const [providerMeta, setProviderMeta] = React.useState<
    Array<{
      at: string;
      provider?: string;
      fallbackFrom?: string;
      fallbackTo?: string;
      fallbackReason?: string;
      reason?: string;
      status?: number;
    }>
  >([]);
  const [recentOrders, setRecentOrders] = React.useState<OrderRecord[]>(orders);

  type ActiveRun = {
    token: number;
    assistantId: string;
    controller: AbortController;
    /** Cancel any scheduled flush, mark the run superseded, and return buffered text. */
    takePending: () => string;
  };

  const recognitionRef = React.useRef<any>(null);
  const bottomRef = React.useRef<HTMLDivElement | null>(null);
  const nearBottomRef = React.useRef(true);
  const seenPlacedOrdersRef = React.useRef<Set<string> | null>(null);
  const messagesRef = React.useRef(messages);
  const activeRunRef = React.useRef<ActiveRun | null>(null);
  const runSeqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const sendRef = React.useRef<(text: string) => void>(() => {});

  React.useImperativeHandle(
    ref,
    () => ({
      sendMessage: (text: string) => sendRef.current(text),
    }),
    []
  );

  React.useEffect(() => {
    messagesRef.current = messages;
    speakRepliesRef.current = speakReplies;
  }, [messages, speakReplies]);

  React.useEffect(() => {
    setRecentOrders(orders);
  }, [orders]);

  // Gentle order-confirmed chime for both chat-streamed place_order traces and
  // client-confirmed receipts (one cue per committed order, mute-respecting).
  React.useEffect(() => {
    const orderIds: string[] = [];
    for (const m of messages) {
      for (const t of m.traces ?? []) {
        if (t.name !== "place_order" || t.isError) continue;
        const receipt = receiptFromTrace(t);
        if (receipt?.orderId) orderIds.push(receipt.orderId);
      }
    }
    if (seenPlacedOrdersRef.current === null) {
      seenPlacedOrdersRef.current = new Set(orderIds);
      return;
    }
    let fresh = false;
    for (const id of orderIds) {
      if (!seenPlacedOrdersRef.current.has(id)) {
        seenPlacedOrdersRef.current.add(id);
        fresh = true;
      }
    }
    if (fresh && speakRepliesRef.current) playEarcon("success");
  }, [messages]);

  // Refresh recent orders from the existing /api/orders endpoint whenever the
  // empty welcome state is showing so the Order Again strip stays current.
  React.useEffect(() => {
    if (messages.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/orders", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { orders?: OrderRecord[] };
        if (!cancelled && Array.isArray(data?.orders)) {
          setRecentOrders(data.orders);
        }
      } catch {
        // Keep existing orders on network error.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [messages.length]);

  const orderAgainOrders = React.useMemo(() => {
    const seen = new Set<string>();
    const out: OrderRecord[] = [];
    for (const order of recentOrders) {
      if (!order || order.status === "CANCELLED") continue;
      const items = Array.isArray(order.itemsSnapshot) ? order.itemsSnapshot : [];
      if (!items.length) continue;
      const signature = `${order.restaurantId}|${items
        .map((item) => `${item.dishId}:${item.quantity}`)
        .join(",")}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      out.push(order);
      if (out.length >= 2) break;
    }
    return out;
  }, [recentOrders]);

  const applyMessages = React.useCallback(
    (updater: (prev: ChatMessage[]) => ChatMessage[]) => {
      setMessages((prev) => {
        const next = updater(prev);
        messagesRef.current = next;
        return next;
      });
    },
    [setMessages]
  );

  function toRequestHistory(list: ChatMessage[]) {
    return list
      .filter((m) => {
        if (m.role === "user") return m.content.trim().length > 0;
        if (!m.content.trim()) return false;
        return m.status === undefined || m.status === "done";
      })
      .map((m) => ({ role: m.role, content: m.content }));
  }

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = activeRunRef.current;
      activeRunRef.current = null;
      active?.takePending();
      active?.controller.abort();
    };
  }, []);

  React.useEffect(() => {
    if (!nearBottomRef.current) return;
    const bottom = bottomRef.current;
    if (!bottom) return;
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    bottom.scrollIntoView({
      behavior: streaming || reduce ? "auto" : "smooth",
      block: "end",
    });
  }, [messages, streaming, phase]);

  React.useEffect(() => {
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    setSpeechSupported(!!SR);
    setTtsSupported(typeof window !== "undefined" && "speechSynthesis" in window);
    try {
      const debug = new URLSearchParams(window.location.search).get("debug");
      if (debug === "1" || debug === "true") setShowTraces(true);
    } catch {
      // Ignore unavailable URLSearchParams.
    }
    return () => {
      try {
        recognitionRef.current?.stop?.();
      } catch {}
    };
  }, []);

  async function runTurn(
    requestMessages: Array<{ role: "user" | "assistant"; content: string }>,
    assistantId: string,
    priorTurn?: PriorTurnHint
  ) {
    const token = ++runSeqRef.current;
    const controller = new AbortController();
    setStreaming(true);
    setPhase("Thinking…");

    let sawDone = false;
    let streamError: string | null = null;
    let sawText = false;
    let disposed = false;
    let pendingText = "";
    let rafId: number | null = null;
    let rafUsesTimeout = false;

    const isCurrent = () => activeRunRef.current?.token === token;

    const cancelScheduled = () => {
      if (rafId != null) {
        if (rafUsesTimeout) window.clearTimeout(rafId);
        else window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const patchAssistant = (patch: Partial<ChatMessage>) => {
      if (disposed || !isCurrent() || !mountedRef.current) return;
      applyMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, ...patch } : m))
      );
    };

    const flushNow = () => {
      cancelScheduled();
      const pending = pendingText;
      pendingText = "";
      if (!pending || disposed || !mountedRef.current) return;
      applyMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + pending } : m))
      );
    };

    const scheduleText = (chunk: string) => {
      if (!chunk || disposed) return;
      pendingText += chunk;
      if (rafId != null) return;
      const flush = () => {
        rafId = null;
        if (disposed) return;
        flushNow();
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafUsesTimeout = false;
        rafId = window.requestAnimationFrame(flush);
      } else {
        rafUsesTimeout = true;
        rafId = window.setTimeout(flush, 16);
      }
    };

    const takePending = () => {
      cancelScheduled();
      disposed = true;
      const pending = pendingText;
      pendingText = "";
      return pending;
    };

    activeRunRef.current = { token, assistantId, controller, takePending };

    const applyEvent = (event: any) => {
      if (disposed || !isCurrent() || !event || typeof event !== "object") return;
      if (event.type === "text" && typeof event.text === "string" && event.text) {
        if (!sawText) {
          sawText = true;
          setPhase("Writing reply…");
        }
        scheduleText(event.text);
      } else if (event.type === "tool_trace") {
        const trace = event as ChatToolTrace;
        applyMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, traces: [...(m.traces ?? []), trace] } : m
          )
        );
        onToolComplete(trace);
        // Respect the user's mute setting (speakReplies) and only play once
        // the Web Audio context was unlocked by a real user gesture.
        if (speakRepliesRef.current && trace.isError) {
          playEarcon("alert");
        }
        const nextPhase = trace.errorCode
          ? "Reviewing guardrail…"
          : TOOL_PHASES[trace.name] ?? "Working…";
        setPhase(nextPhase);
      } else if (event.type === "options" && Array.isArray(event.options)) {
        const options = event.options
          .filter((opt: unknown): opt is Record<string, unknown> => {
            if (!opt || typeof opt !== "object") return false;
            const o = opt as Record<string, unknown>;
            return (
              typeof o.label === "string" &&
              o.label.trim().length > 0 &&
              typeof o.prompt === "string" &&
              o.prompt.trim().length > 0
            );
          })
          .slice(0, 4)
          .map((o: Record<string, unknown>) => ({
            label: String(o.label).trim().slice(0, 60),
            prompt: String(o.prompt).trim().slice(0, 120),
            ...(typeof o.description === "string" && o.description.trim()
              ? { description: String(o.description).trim().slice(0, 140) }
              : {}),
          }));
        const pendingRaw = event.pendingClarification;
        const pendingClarification =
          pendingRaw &&
          typeof pendingRaw === "object" &&
          (pendingRaw as Record<string, unknown>).kind === "meal_weight"
            ? {
                kind: "meal_weight" as const,
                ...(typeof (pendingRaw as Record<string, unknown>).originalText ===
                "string"
                  ? {
                      originalText: String(
                        (pendingRaw as Record<string, unknown>).originalText
                      )
                        .replace(/[\u0000-\u001f\u007f]/g, " ")
                        .replace(/\s+/g, " ")
                        .trim()
                        .slice(0, 220),
                    }
                  : {}),
              }
            : undefined;
        if (options.length) {
          applyMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    options,
                    ...(pendingClarification ? { pendingClarification } : {}),
                  }
                : m
            )
          );
        }
      } else if (event.type === "meta") {
        const metaEntry: {
          at: string;
          provider?: string;
          fallbackFrom?: string;
          fallbackTo?: string;
          fallbackReason?: string;
          reason?: string;
          status?: number;
        } = {
          at: new Date().toISOString(),
          ...(typeof event.provider === "string" ? { provider: event.provider } : {}),
          ...(typeof event.fallbackFrom === "string"
            ? { fallbackFrom: event.fallbackFrom }
            : {}),
          ...(typeof event.fallbackTo === "string" ? { fallbackTo: event.fallbackTo } : {}),
          ...(typeof event.fallbackReason === "string"
            ? { fallbackReason: event.fallbackReason }
            : {}),
          ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
          ...(typeof event.status === "number" ? { status: event.status } : {}),
        };
        if (metaEntry.fallbackTo || metaEntry.fallbackFrom) {
          // Keep failover details out of customer-facing copy; full telemetry
          // is rendered only inside Developer Traces (toggle or ?debug=1).
          setPhase("Just a moment…");
          setProviderMeta((prev) => [...prev.slice(-19), metaEntry]);
        }
      } else if (event.type === "error") {
        streamError =
          typeof event.message === "string" && event.message ? event.message : "Agent error.";
        setPhase("Error");
      } else if (event.type === "done") {
        sawDone = true;
      }
    };

    try {
      // Safari-safe POST: client Idempotency-Key + one bounded retry (250ms)
      // only when fetch rejects with a TypeError before any response arrives.
      const { res } = await postWithIdempotency(
        "/api/chat",
        {
          messages: requestMessages,
          ...(priorTurn ? { priorTurn } : {}),
        },
        { scope: "chat", signal: controller.signal }
      );
      if (disposed) return;

      if (!res.ok) {
        const data = await res.json().catch(() => ({} as any));
        if (disposed) return;
        flushNow();
        if (controller.signal.aborted) {
          patchAssistant({ status: "stopped", error: undefined });
          return;
        }
        patchAssistant({
          status: "error",
          error: data.message || "Chat is unavailable.",
        });
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error("No stream returned.");
      const decoder = new TextDecoder();
      let buffer = "";
      let stopReading = false;

      const processFrame = (frame: string) => {
        const dataLines: string[] = [];
        for (const rawLine of frame.split(/\r\n|\n|\r/)) {
          if (!rawLine || rawLine.startsWith(":")) continue;
          if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
        }
        if (!dataLines.length) return;
        const payload = dataLines.join("\n").trim();
        if (!payload || payload === "[DONE]") return;
        try {
          const parsed = JSON.parse(payload);
          applyEvent(parsed);
          if (parsed?.type === "done") stopReading = true;
        } catch {
          // Ignore malformed fragment.
        }
      };

      const drainFrames = (final: boolean) => {
        while (true) {
          const match = buffer.match(/\r\n\r\n|\n\n|\r\r/);
          if (!match || match.index === undefined) break;
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          processFrame(frame);
        }
        if (final && buffer.trim()) {
          const tail = buffer;
          buffer = "";
          processFrame(tail);
        }
      };

      while (!stopReading && !disposed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (disposed) return;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          drainFrames(false);
        }
      }
      if (disposed) return;
      if (!stopReading) {
        // Flush any trailing multi-byte UTF-8 sequence and final unterminated frame.
        buffer += decoder.decode();
        drainFrames(true);
      } else {
        void reader.cancel().catch(() => {});
      }
      if (disposed) return;

      flushNow();
      if (controller.signal.aborted) {
        patchAssistant({ status: "stopped", error: undefined });
        return;
      }
      if (streamError) {
        patchAssistant({ status: "error", error: streamError });
        return;
      }
      if (!sawDone) {
        patchAssistant({
          status: "interrupted",
          error: "Connection to Genie was interrupted.",
        });
        return;
      }
      patchAssistant({ status: "done", error: undefined });
    } catch (err) {
      if (disposed) return;
      flushNow();
      if (controller.signal.aborted) {
        patchAssistant({ status: "stopped", error: undefined });
        return;
      }
      const message =
        err instanceof Error && err.message === "No stream returned."
          ? "No stream returned."
          : "Connection to Genie was interrupted.";
      patchAssistant({ status: "interrupted", error: message });
    } finally {
      if (!disposed) flushNow();
      if (activeRunRef.current?.token === token) {
        activeRunRef.current = null;
        if (mountedRef.current) {
          setStreaming(false);
          setPhase(null);
        }
      }
    }
  }

  function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;

    // Explicit confirmation after a live preview executes place_order directly
    // (no preview re-print, no duplicate submit while one is in flight).
    // >₹2,000 previews require the explicit high-value confirmation text and
    // must never place off a plain "yes"/"confirm".
    const highValueNeedsExplicit =
      Boolean(activePreview?.requiresHighValueConfirm) &&
      !isHighValueConfirmReplyText(trimmed);
    if (
      activePreview &&
      onConfirmReply &&
      isConfirmReplyText(trimmed) &&
      !highValueNeedsExplicit
    ) {
      if (confirming) {
        setDraft("");
        return;
      }
      if (!streaming) {
        setDraft("");
        nearBottomRef.current = true;
        void onConfirmReply(trimmed);
        return;
      }
    }

    // Intentionally supersede any in-flight turn: finalize its bubble cleanly
    // (drop if empty, keep partial text as stopped without an error banner).
    const old = activeRunRef.current;
    let pending = "";
    if (old) {
      activeRunRef.current = null;
      pending = old.takePending();
      old.controller.abort();
    }

    let base = messagesRef.current;
    if (old) {
      const cleaned: ChatMessage[] = [];
      for (const m of base) {
        if (m.id === old.assistantId) {
          const content = m.content + pending;
          if (!content.trim()) continue;
          cleaned.push({ ...m, content, status: "stopped", error: undefined });
        } else {
          cleaned.push(m);
        }
      }
      base = cleaned;
    }

    const priorTurn = buildPriorTurnHint(base);
    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: trimmed };
    const assistantId = crypto.randomUUID();
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      traces: [],
      status: "streaming",
    };
    const requestMessages = toRequestHistory([...base, userMsg]);
    setDraft("");
    nearBottomRef.current = true;
    const next = [...base, userMsg, assistantMsg];
    messagesRef.current = next;
    setMessages((prev) => {
      const latestBase = old
        ? prev.reduce<ChatMessage[]>((acc, m) => {
            if (m.id === old.assistantId) {
              const content = m.content + pending;
              if (content.trim()) {
                acc.push({ ...m, content, status: "stopped", error: undefined });
              }
            } else {
              acc.push(m);
            }
            return acc;
          }, [])
        : prev;
      const outgoing = [...latestBase, userMsg, assistantMsg];
      messagesRef.current = outgoing;
      return outgoing;
    });
    void runTurn(requestMessages, assistantId, priorTurn);
  }

  React.useEffect(() => {
    sendRef.current = send;
  });

  function stopStreaming() {
    const active = activeRunRef.current;
    if (!active) return;
    active.controller.abort();
    setPhase("Stopping…");
  }

  function retryLast() {
    if (activeRunRef.current) return;
    const list = messagesRef.current;
    let assistantIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === "assistant") {
        assistantIdx = i;
        break;
      }
    }
    if (assistantIdx < 0) return;
    const failed = list[assistantIdx];
    if (!failed.status || failed.status === "done" || failed.status === "streaming") return;
    let userIdx = -1;
    for (let i = assistantIdx - 1; i >= 0; i--) {
      if (list[i].role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;
    const requestMessages = toRequestHistory(list.slice(0, userIdx + 1));
    if (!requestMessages.length) return;
    const priorTurn = buildPriorTurnHint(list.slice(0, userIdx));
    const assistantId = crypto.randomUUID();
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      traces: [],
      status: "streaming",
    };
    const next = [...list.slice(0, assistantIdx), assistantMsg];
    messagesRef.current = next;
    setMessages(next);
    nearBottomRef.current = true;
    void runTurn(requestMessages, assistantId, priorTurn);
  }

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  }

  function toggleMic() {
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) return;
    if (listening) {
      try {
        recognitionRef.current?.stop?.();
      } catch {}
      setListening(false);
      return;
    }
    const rec = new SR();
    recognitionRef.current = rec;
    rec.lang = "en-IN";
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (event: any) => {
      let text = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        text += event.results[i][0]?.transcript || "";
      }
      setDraft(text.trim());
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    try {
      rec.start();
      setListening(true);
      if (speakRepliesRef.current) playEarcon("listen", { gesture: true });
    } catch {
      setListening(false);
    }
  }

  function toggleSpeakReplies() {
    const next = !speakReplies;
    speakRepliesRef.current = next;
    setSpeakReplies(next);
    try {
      if (!next) window.speechSynthesis?.cancel();
    } catch {
      // Ignore unavailable speechSynthesis.
    }
    if (next) {
      // Unlock Web Audio on this user gesture and acknowledge with a soft cue.
      unlockEarcon();
      playEarcon("cue", { gesture: true });
    }
  }

  React.useEffect(() => {
    if (!speakReplies || !ttsSupported || streaming) return;
    const last = [...messages]
      .reverse()
      .find(
        (m) =>
          m.role === "assistant" &&
          m.content.trim() &&
          (m.status === undefined || m.status === "done")
      );
    if (!last) return;
    // Speak only the latest completed assistant turn, as one concise sentence.
    const id = last.id;
    const spoken = conciseSpokenSentence(last.content);
    if (!spoken) return;
    const w = window as any;
    if (w.__tgLastSpoken === id) return;
    w.__tgLastSpoken = id;
    try {
      if (speakRepliesRef.current) playEarcon("cue");
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(spoken);
      u.lang = /[\u0900-\u097F]/.test(spoken) ? "hi-IN" : "en-IN";
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
    } catch {}
  }, [messages, speakReplies, ttsSupported, streaming]);

  function placedOrderIdForMessage(m: ChatMessage): string | null {
    const traces = m.traces ?? [];
    for (let i = traces.length - 1; i >= 0; i--) {
      const t = traces[i];
      if (t.name !== "place_order" || t.isError) continue;
      const r: any = t.result;
      const id = r?.order?.id || r?.orderId || r?.id;
      if (typeof id === "string" && id) return id;
    }
    return null;
  }

  const cartQuantities = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const item of cart?.items ?? []) map.set(item.dishId, item.quantity);
    return map;
  }, [cart]);

  function orderAgainSummary(order: OrderRecord): string {
    const items = Array.isArray(order.itemsSnapshot) ? order.itemsSnapshot : [];
    const parts = items
      .slice(0, 3)
      .map((item) => `${item.quantity > 1 ? `${item.quantity}× ` : ""}${item.name}`);
    const extra = items.length > 3 ? ` +${items.length - 3} more` : "";
    return `${parts.join(", ")}${extra}`;
  }

  function orderAgainPrompt(order: OrderRecord): string {
    const restaurant =
      order.restaurantName?.trim() || order.restaurantId || "my previous restaurant";
    const summary = orderAgainSummary(order);
    return `Reorder from ${restaurant}: ${summary}. Please check my diet and allergens on the live menu before adding anything to my cart.`;
  }

  return (
    <Card
      className="flex h-full min-h-[520px] flex-col overflow-hidden border-[var(--color-border-subtle)] shadow-[0_1px_2px_rgba(28,25,23,0.04),0_18px_44px_-32px_rgba(28,25,23,0.28)]"
      aria-busy={streaming}
    >
      <div className="flex items-center gap-2.5 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3 sm:px-5">
        <span
          className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
          aria-hidden="true"
        >
          <Sparkles size={15} />
        </span>
        <div className="min-w-0">
          <p className="font-display text-sm font-semibold leading-tight tracking-tight text-[var(--color-text-primary)]">
            Genie
          </p>
          <p className="hidden text-[10px] leading-tight text-[var(--color-text-muted)] sm:block">
            Safe food concierge
          </p>
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShowTraces((v) => !v)}
            aria-pressed={showTraces}
            aria-label="Toggle developer traces"
            title="Developer Traces"
            className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-full border px-2 text-[10px] font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] max-md:h-11 max-md:px-2.5 ${
              showTraces
                ? "border-[var(--color-border-strong)] bg-[var(--color-bg-subtle)] text-[var(--color-text-primary)]"
                : "border-transparent text-[var(--color-text-muted)] hover:border-[var(--color-border-subtle)] hover:bg-[var(--color-bg-subtle)] hover:text-[var(--color-text-secondary)]"
            }`}
          >
            <Code2 size={11} aria-hidden="true" />
            <span className="hidden sm:inline">Developer Traces</span>
          </button>
          <span
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-muted)]"
            aria-live="polite"
          >
            {streaming ? (
              <>
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-brand-primary)] animate-pulse motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span className="truncate">{phase ?? "Working…"}</span>
              </>
            ) : (
              <>
                <ShieldCheck
                  size={12}
                  className="shrink-0 text-[var(--color-veg-green)]"
                  aria-hidden="true"
                />
                <span className="truncate">Diet &amp; allergen guarded</span>
              </>
            )}
          </span>
        </div>
      </div>

      {showTraces && providerMeta.length > 0 && (
        <div
          className="border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] px-4 py-2 sm:px-5"
          aria-label="Developer provider telemetry"
        >
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-muted)]">
            Developer provider telemetry
          </p>
          <ul className="mt-1 space-y-0.5 font-mono text-[10px] leading-relaxed text-[var(--color-text-secondary)]">
            {providerMeta.map((entry, i) => (
              <li key={`${entry.at}-${i}`} className="break-words">
                {entry.fallbackFrom && entry.fallbackTo
                  ? `fallback ${entry.fallbackFrom} -> ${entry.fallbackTo}${
                      entry.fallbackReason ? ` (${entry.fallbackReason}` : ""
                    }${entry.fallbackReason && entry.status ? ` HTTP ${entry.status}` : ""}${
                      entry.fallbackReason ? ")" : ""
                    }`
                  : `provider ${entry.provider ?? "unknown"}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div
        className="thin-scrollbar flex-1 space-y-5 overflow-y-auto bg-[var(--color-bg-surface)] px-4 py-5 sm:px-5"
        onScroll={handleScroll}
      >
        {messages.length === 0 ? (
          <div className="rise-in mx-auto max-w-[660px] pb-1 pt-2 sm:pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
                <Flame size={12} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
                Kitchens near you, live
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
                Hinglish bhi chalega
              </span>
            </div>
            <h2 className="mt-3 max-w-[18ch] font-display text-[1.9rem] font-semibold leading-[1.06] tracking-tight text-[var(--color-text-primary)] sm:max-w-none sm:text-[2.35rem]">
              What are you craving{" "}
              <span className="text-[var(--color-brand-text)]">today?</span>
            </h2>
            <p className="mt-2 max-w-[54ch] text-sm leading-relaxed text-[var(--color-text-secondary)]">
              Pick a craving or describe a cuisine, dish, spice level, budget, or ETA. Every item is
              checked against your diet and allergens before it reaches your cart.
            </p>

            {orderAgainOrders.length > 0 && (
              <div className="mt-4" aria-label="Order Again">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--color-text-muted)]">
                  <RotateCcw
                    size={11}
                    className="text-[var(--color-brand-primary)]"
                    aria-hidden="true"
                  />
                  Order Again
                </p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {orderAgainOrders.map((order) => {
                    const restaurant =
                      order.restaurantName?.trim() || order.restaurantId || "Previous order";
                    const summary = orderAgainSummary(order);
                    return (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => send(orderAgainPrompt(order))}
                        disabled={streaming || confirming}
                        title={`Reorder from ${restaurant}: ${summary}`}
                        className="group flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-[var(--radius-card)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3 py-2.5 text-left shadow-[0_1px_2px_rgba(28,25,23,0.03)] transition-[transform,border-color,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-[var(--color-brand-primary)]/45 hover:shadow-[0_10px_22px_-18px_rgba(28,25,23,0.35)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                      >
                        <span
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
                          aria-hidden="true"
                        >
                          <RotateCcw size={14} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] font-semibold leading-snug text-[var(--color-text-primary)]">
                              {restaurant}
                            </span>
                            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-[var(--color-brand-text)]">
                              {inr(order.totalAmount)}
                            </span>
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] leading-snug text-[var(--color-text-muted)]">
                            {summary}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="mt-4">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--color-text-muted)]">
                Quick cravings
              </p>
              <div className="no-scrollbar -mx-4 mt-2 flex snap-x gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0">
                {CRAVING_CHIPS.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={() => send(chip.prompt)}
                    title={chip.prompt}
                    className="group inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-2 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] py-1 pl-1 pr-3.5 text-xs font-semibold text-[var(--color-text-primary)] shadow-[0_1px_2px_rgba(28,25,23,0.05)] transition-[transform,border-color,box-shadow,background-color,color] duration-150 ease-out hover:-translate-y-px hover:border-[var(--color-brand-primary)] hover:bg-[var(--color-bg-accent-tint)] hover:text-[var(--color-brand-text)] hover:shadow-[0_8px_20px_-12px_rgba(204,61,0,0.45)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0 sm:flex-[1_1_calc(33.333%-0.5rem)] sm:justify-center"
                  >
                    <span
                      className="h-8 w-8 shrink-0 overflow-hidden rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] transition-colors duration-150 group-hover:border-[var(--color-brand-primary)]/35 motion-reduce:transition-none"
                      aria-hidden="true"
                    >
                      <img
                        src={chip.img}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                    </span>
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--color-text-muted)]">
                Start with a prompt
              </p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {STARTER_CARDS.map(({ title, subtitle, prompt, Icon }) => (
                  <button
                    key={title}
                    type="button"
                    onClick={() => send(prompt)}
                    className="group flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-[var(--radius-card)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-3 py-2.5 text-left shadow-[0_1px_2px_rgba(28,25,23,0.03)] transition-[transform,border-color,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-[var(--color-brand-primary)]/45 hover:shadow-[0_10px_22px_-18px_rgba(28,25,23,0.35)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                  >
                    <span
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)]"
                      aria-hidden="true"
                    >
                      <Icon size={15} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-semibold leading-snug text-[var(--color-text-primary)]">
                        {title}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-[1.45] text-[var(--color-text-muted)]">
                        {subtitle}
                      </span>
                    </span>
                    <ChevronRight
                      size={14}
                      className="shrink-0 text-[var(--color-border-strong)] transition-colors duration-150 group-hover:text-[var(--color-brand-primary)] motion-reduce:transition-none"
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--color-border-subtle)] pt-3 text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck size={13} className="text-[var(--color-veg-green)]" aria-hidden="true" />
                Diet &amp; allergens checked live
              </span>
              <span className="inline-flex items-center gap-1.5">
                <IndianRupee size={12} className="text-[var(--color-brand-primary)]" aria-hidden="true" />
                <span className="tabular-nums">Transparent INR totals before you confirm</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Clock size={12} className="text-[var(--color-text-muted)]" aria-hidden="true" />
                Live tracking after ordering
              </span>
            </div>
          </div>
        ) : (
          messages.map((m, idx) => {
            const isLast = idx === messages.length - 1;
            const recs = m.role === "assistant" ? recommendationsForMessage(m) : null;
            const recsRestaurantCount = recs
              ? new Set(
                  recs.items
                    .map((dish) => dish.restaurantName)
                    .filter((name): name is string => Boolean(name))
                ).size
              : 0;
            const showQuickOptions =
              m.role === "assistant" &&
              isLast &&
              (m.status === undefined || m.status === "done") &&
              (m.options?.length ?? 0) > 0;
            const pairings = m.role === "assistant" ? pairingsForMessage(m) : [];
            const receipt = m.role === "assistant" ? receiptForMessage(m) : null;
            const placedOrderId =
              m.role === "assistant"
                ? receipt?.orderId ?? placedOrderIdForMessage(m)
                : null;
            const showZeroResultChips =
              m.role === "assistant" &&
              (m.status === undefined || m.status === "done") &&
              isZeroResultMessage(m);
            let priorUserText = "";
            if (showZeroResultChips) {
              for (let j = idx - 1; j >= 0; j--) {
                const candidate = messages[j];
                if (candidate.role === "user" && candidate.content.trim()) {
                  priorUserText = candidate.content;
                  break;
                }
              }
            }
            const recoveryPrompts = showZeroResultChips
              ? recoveryPromptsForText(priorUserText)
              : [];
            const showStatus =
              m.role === "assistant" &&
              m.status !== undefined &&
              m.status !== "streaming" &&
              m.status !== "done" &&
              !(m.status === "stopped" && !isLast);
            const statusTone =
              m.status === "error"
                ? "border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] text-[var(--color-guardrail-text)]"
                : m.status === "interrupted"
                ? "border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]"
                : "border-[var(--color-border-subtle)] bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)]";
            return (
              <div
                key={m.id}
                className={
                  m.role === "user" ? "flex justify-end" : "flex items-start gap-2.5"
                }
              >
                {m.role === "assistant" && (
                  <span
                    className="mt-0.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-accent-tint)] text-[var(--color-brand-primary)] sm:flex"
                    aria-hidden="true"
                  >
                    <Sparkles size={14} />
                  </span>
                )}
                <div
                  className={m.role === "user" ? "max-w-[85%]" : "min-w-0 w-full max-w-[640px]"}
                >
                  {m.role === "user" ? (
                    m.content && (
                      <div className="rounded-[var(--radius-card)] rounded-br-[4px] border border-[var(--color-brand-primary)]/15 bg-[var(--color-bg-accent-tint)] px-4 py-2.5 text-sm leading-relaxed text-[var(--color-text-primary)] shadow-[0_1px_2px_rgba(28,25,23,0.03)]">
                        <span className="whitespace-pre-wrap">{m.content}</span>
                      </div>
                    )
                  ) : (
                    (m.content || m.status === "streaming") && (
                      <div className="rounded-[var(--radius-card)] rounded-tl-[4px] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] px-4 py-3 text-[0.9rem] leading-relaxed text-[var(--color-text-primary)] shadow-[0_1px_2px_rgba(28,25,23,0.03)]">
                        {m.content ? (
                          renderMarkdown(m.content)
                        ) : (
                          <div className="flex items-center gap-2.5 py-0.5">
                            <span className="flex items-center gap-1" aria-hidden="true">
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-brand-primary)] animate-pulse motion-reduce:animate-none" />
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-brand-primary)]/70 animate-pulse [animation-delay:120ms] motion-reduce:animate-none" />
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-brand-primary)]/45 animate-pulse [animation-delay:240ms] motion-reduce:animate-none" />
                            </span>
                            <span className="text-xs font-medium text-[var(--color-text-muted)]">
                              {phase ?? "Thinking…"}
                            </span>
                          </div>
                        )}
                        {m.status === "streaming" && m.content && (
                          <span
                            aria-hidden="true"
                            className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 rounded-[1px] bg-[var(--color-brand-primary)] animate-pulse motion-reduce:animate-none"
                          />
                        )}
                      </div>
                    )
                  )}
                  {showQuickOptions && (
                    <div
                      className="mt-2.5 flex flex-wrap items-center gap-2"
                      role="group"
                      aria-label="Choose a meal type"
                    >
                      <span className="text-[11px] font-medium text-[var(--color-text-muted)]">
                        Choose one:
                      </span>
                      {m.options!.map((option) => (
                        <Button
                          key={`${option.label}:${option.prompt}`}
                          type="button"
                          size="sm"
                          variant="outline"
                          title={option.description || option.prompt}
                          onClick={() => send(option.prompt)}
                          disabled={streaming || confirming}
                          className="rounded-full border-[var(--color-brand-primary)]/35 bg-[var(--color-bg-accent-tint)] font-semibold text-[var(--color-brand-text)] hover:border-[var(--color-brand-primary)] hover:bg-[var(--color-bg-surface)]"
                        >
                          {option.label}
                        </Button>
                      ))}
                    </div>
                  )}
                  {m.role === "assistant" && recs && recs.items.length > 0 && (
                    <div className="mt-2.5">
                      <p className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-secondary)]">
                        <ShieldCheck
                          size={12}
                          className="text-[var(--color-veg-green)]"
                          aria-hidden="true"
                        />
                        {recs.scope === "meal_weight"
                          ? `All ${recs.items.length} matching ${
                              recs.weight === "heavy"
                                ? "heavy full meals"
                                : "light snack / tiffin options"
                            }${
                              recsRestaurantCount > 1
                                ? ` across ${recsRestaurantCount} restaurants`
                                : ""
                            }`
                          : `Verified safe picks${
                              recs.restaurantName
                                ? ` from ${recs.restaurantName}`
                                : ""
                            }`}
                      </p>
                      <div className="grid gap-2">
                        {recs.items.map((dish) => (
                          <DishRecommendationCard
                            key={dish.id}
                            dish={dish}
                            showRestaurant={
                              recs.scope === "meal_weight" &&
                              recsRestaurantCount > 1
                            }
                            cartQuantity={cartQuantities.get(dish.id) ?? 0}
                            disabled={streaming || confirming}
                            onAddDish={onAddDish}
                            onSetQuantity={onSetQuantity}
                            onRemoveItem={onRemoveItem}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                  {m.role === "assistant" && pairings.length > 0 && (
                    <div className="mt-2.5">
                      <p className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-secondary)]">
                        <UtensilsCrossed
                          size={12}
                          className="text-[var(--color-brand-primary)]"
                          aria-hidden="true"
                        />
                        Safe pairing ideas
                        {pairings[0].restaurantName
                          ? ` from ${cleanContextText(pairings[0].restaurantName)}`
                          : ""}
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {pairings.map((dish) => (
                          <PairingCard key={dish.id} dish={dish} />
                        ))}
                      </div>
                    </div>
                  )}
                  {showZeroResultChips && (
                    <div
                      className="mt-2.5 flex flex-wrap items-center gap-2"
                      role="group"
                      aria-label="Recover from zero results"
                    >
                      <span className="text-[11px] font-medium text-[var(--color-text-muted)]">
                        Try a quick change:
                      </span>
                      {recoveryPrompts.map((prompt, promptIdx) => (
                        <Button
                          key={prompt}
                          type="button"
                          size="sm"
                          variant="outline"
                          title={prompt}
                          onClick={() => send(prompt)}
                        >
                          {RECOVERY_LABELS[promptIdx] ?? "Try again"}
                        </Button>
                      ))}
                    </div>
                  )}
                  {receipt && (
                    <OrderReceiptCard
                      receipt={receipt}
                      deliveryAddress={
                        receiptMeta?.[receipt.orderId]?.deliveryAddress ?? deliveryAddress
                      }
                      prefs={receiptMeta?.[receipt.orderId]?.prefs ?? orderPrefs ?? null}
                    />
                  )}
                  {showTraces && m.traces && m.traces.length > 0 && (
                    <ToolTraceGroup traces={m.traces} />
                  )}
                  {showStatus && (
                    <div
                      role={m.status === "error" ? "alert" : "status"}
                      className={`mt-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-button)] border px-3 py-2 text-xs ${statusTone}`}
                    >
                      <span>
                        {m.status === "stopped"
                          ? "Stopped."
                          : m.error || "Connection to Genie was interrupted."}
                      </span>
                      {isLast && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="ml-auto"
                          onClick={retryLast}
                          disabled={streaming}
                          aria-label="Retry last message"
                        >
                          <RotateCcw size={13} />
                          Retry
                        </Button>
                      )}
                    </div>
                  )}
                  {m.role === "assistant" && placedOrderId && (
                    <div className="mt-3">
                      <OrderTracker
                        orderId={placedOrderId}
                        createdAt={receipt?.createdAt}
                        onCancelled={onOrderCancelled}
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
        className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-canvas)] px-3 py-2.5 sm:px-4 sm:py-3"
      >
        <div className="flex items-center gap-1.5 rounded-[16px] border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] p-1.5 shadow-[0_1px_2px_rgba(28,25,23,0.05),0_8px_20px_-16px_rgba(28,25,23,0.35)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--color-brand-primary)] focus-within:shadow-[0_0_0_3px_var(--color-bg-accent-tint),0_10px_24px_-18px_rgba(204,61,0,0.5)] sm:gap-2">
          {speechSupported && (
            <Button
              type="button"
              variant={listening ? "secondary" : "ghost"}
              size="sm"
              className="shrink-0 rounded-full"
              onClick={toggleMic}
              aria-label={listening ? "Stop voice input" : "Start voice input"}
            >
              {listening ? <MicOff size={16} /> : <Mic size={16} />}
            </Button>
          )}
          {ttsSupported && (
            <Button
              type="button"
              variant={speakReplies ? "secondary" : "ghost"}
              size="sm"
              className="shrink-0 rounded-full"
              onClick={toggleSpeakReplies}
              aria-label={speakReplies ? "Mute spoken replies" : "Speak replies"}
              title={speakReplies ? "Mute replies" : "Speak replies"}
            >
              {speakReplies ? <Volume2 size={16} /> : <VolumeX size={16} />}
            </Button>
          )}
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              listening
                ? "Listening…"
                : streaming
                ? "Type a follow-up — sending will stop the current reply"
                : "Ask Genie for dishes, cart edits, or a preview…"
            }
            aria-label="Message Genie"
            className="min-h-[40px] border-transparent bg-transparent px-2 shadow-none focus:border-transparent focus:ring-0 max-md:min-h-[44px]"
          />
          {streaming && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 rounded-full"
              onClick={stopStreaming}
              aria-label="Stop generating"
            >
              <Square size={13} />
              <span className="hidden sm:inline">Stop</span>
            </Button>
          )}
          <Button
            type="submit"
            disabled={!draft.trim()}
            aria-label="Send message"
            className="min-h-[40px] shrink-0 rounded-[10px] px-3 max-md:min-h-[44px]"
          >
            <Send size={15} />
            <span className="hidden sm:inline">Send</span>
          </Button>
        </div>
        <p className="mt-1.5 hidden text-center text-[10px] text-[var(--color-text-muted)] sm:block">
          Genie checks your diet &amp; allergens before adding any dish to your cart.
        </p>
      </form>
    </Card>
  );
});
