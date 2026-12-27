import { getAuthUser } from "@/lib/auth";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { buildAgentSystemPrompt } from "@/lib/agent/systemPrompt";
import { buildAgentContext, getPendingConfirmationForUser } from "@/lib/agent/context";
import {
  classifyCancelIntent,
  classifyOrderFlowIntent,
  type CancelIntent,
  type OrderFlowIntent,
} from "@/lib/agent/orderFlow";
import {
  getProviderChain,
  isFallbackError,
  type ProviderEvent,
  type ProviderMessage,
} from "@/lib/agent/providers";
import { compactOlderToolResults } from "@/lib/agent/compact";
import {
  baseDishSlug,
  contextHasDishName,
  detectRequestedCategory,
  extractDishNamesFromText,
  extractMenuContext,
  findDishInMenu,
  hasExplicitDishAction,
  isDiscoveryBrowseRequest,
  isVagueDiscoveryRequest,
  priorMenuPromptBlock,
  rankMenuDishesForRequest,
  rememberDiscoveryDishes,
  rememberMenuContext,
  resolveFollowupPlan,
  type FollowupDishTarget,
  type FollowupPlan,
  type PriorMenuContext,
  type PriorMenuDish,
} from "@/lib/agent/followup";
import {
  clearMealWeightPending,
  detectMealWeightChoice,
  detectMealWeightQuery,
  isMealWeightClarificationText,
  mealWeightClarificationText,
  MEAL_WEIGHT_OPTIONS,
  parseMealWeightConstraints,
  peekMealWeightPending,
  rememberMealWeightPending,
  sanitizeMealWeightOriginal,
  sanitizeMealWeightPending,
  type MealWeightConstraints,
} from "@/lib/agent/mealWeight";
import {
  findMealWeightDishes,
  type MealWeightSearchResult,
} from "@/lib/agent/mealWeightSearch";
import { executeBoundTool, TOOL_NAMES, summarizeArgs, type ToolName } from "@/lib/agent/tools";
import { getCartPayload } from "@/lib/commerce/cartView";
import {
  getLatestOrderForUser,
  getOrderByShortIdForUser,
  guardrailRejection,
  stripDietaryWords,
} from "@/lib/commerce/service";
import {
  checkAllergenCompliance,
  checkDietCompliance,
  sanitizeUntrustedText,
} from "@/lib/commerce/guardrails";
import type { DishRecommendation } from "@/lib/client-types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type IncomingMessage = { role: "user" | "assistant"; content: string };

const EXPLICIT_CONFIRM = /\b(yes|confirm|confirmed|place it|place the order|go ahead|proceed|place order)\b/i;
const BARE_CONFIRM = /^(yes|yep|yeah|sure|works|that works|ok|okay|fine|confirmed|confirm|go ahead|proceed|place it|place the order|sounds good)[.! ]*$/i;
const ORDER_IT_ONLY_RE = /^(?:please\s+)?order\s+(?:it|this|that)(?:\s+please)?[.!?]*$/i;
const HIGH_VALUE_EXPLICIT =
  /\b(second|explicit)\s+confirmation\b|\bconfirm(?:ed|ing)?\b.*\b(high[\s-]?value|₹?2,?000|above|total|order)\b|\b(high[\s-]?value|₹?2,?000)\b.*\bconfirm/i;

const CART_CLAIM_RE =
  /\b(added|put|placed)\b[^.!?\n]*\b(to|in)\b[^.!?\n]*\byour cart\b|\byour cart\b[^.!?\n]*\b(now (has|contains|includes))\b/i;
const ORDER_PLACED_CLAIM_RE =
  /\b(order (has been|is|was)?\s*placed|placed your order|order confirmed|successfully (ordered|placed)|your order is (on its way|confirmed|placed)|order id\b)/i;

const MAX_TOOL_ROUNDS = 6;
const MAX_SEARCH_CALLS_PER_TURN = 2;
const DELIVERY_ADDRESS_REQUIRED = "Delivery address required";
const ADDRESS_REQUEST_REPLY =
  'Delivery address required before I can preview your order. Please share your full delivery address with Flat/House, Street/Area, and a nearby landmark — for example: "Deliver to Flat 402, Wakad, near D-Mart".';
const ADDRESS_RETRY_REPLY =
  'Delivery address required. Please share your full delivery address with Flat/House, Street/Area, and a nearby landmark — for example: "Deliver to Flat 402, Wakad, near D-Mart".';
const ADDRESS_FOLLOWUP_CUE_RE =
  /\b(?:delivery address required|share your (?:full )?delivery address|add your (?:full )?delivery address|what(?:'s| is) your (?:full )?delivery address)\b/i;
const EXPLICIT_ADDRESS_LEAD_RE =
  /^(?:(?:please\s+)?(?:deliver|ship|send|drop)(?:\s+(?:it|my\s+order|the\s+order|my\s+food))?\s+(?:to|at)\b|(?:my\s+)?(?:full\s+)?(?:delivery\s+)?address\s*(?:is|:)|address\s*:)/i;
const ADDRESS_LEAD_STRIP_RE =
  /^(?:(?:please\s+)?(?:deliver|ship|send|drop)(?:\s+(?:it|my\s+order|the\s+order|my\s+food))?\s+(?:to|at)|(?:my\s+)?(?:full\s+)?(?:delivery\s+)?address\s*(?:is|:)|address\s*:|(?:use|save)\s+(?:this\s+)?address\s*:?)\s*/i;
const ADDRESS_WORD_RE =
  /\b(?:flat|house|apt|apartment|room|floor|building|bldg|tower|block|sector|phase|street|road|rd|marg|lane|ln|nagar|colony|society|residency|enclave|layout|extension|extn|area|village|city|district|near|opposite|beside|behind|landmark|chowk|circle|park|gate|wing|wakad|baner|kothrud|hinjewadi|andheri|bandra|powai|indiranagar|koramangala)\b/i;

function hasUsableDeliveryAddress(address: string | null | undefined): boolean {
  const value = String(address ?? "").trim();
  if (!value) return false;
  if (value.toLowerCase() === DELIVERY_ADDRESS_REQUIRED.toLowerCase()) return false;
  if (/^address on file in your profile$/i.test(value)) return false;
  return true;
}

/** Parse a free-form chat address reply into a clean single-string address. */
function parseDeliveryAddressReply(raw: string): string | null {
  let text = String(raw ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 320) return null;
  for (let i = 0; i < 2; i++) {
    const next = text.replace(ADDRESS_LEAD_STRIP_RE, "").trim();
    if (next === text) break;
    text = next;
  }
  text = text
    .replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, "")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length < 6) return null;
  text = sanitizeUntrustedText(text).slice(0, 180).trim();
  if (!text || /\[FILTERED\]/i.test(text)) return null;
  const lower = text.toLowerCase();
  if (
    /^(?:yes+|yeah|yep|y|no|nope|ok(?:ay)?|sure|confirm(?:ed)?|go\s+ahead|proceed|haan|han|nahi|wait|cancel|stop|thanks?)[\s.!?]*$/.test(
      lower
    )
  ) {
    return null;
  }
  if (classifyOrderFlowIntent(text, "") || classifyCancelIntent(text, "")) return null;
  if (/^(?:why|what|where|when|how|who|which|can\s+you|could\s+you|do\s+you|is\s+it)\b/i.test(lower) && !/\d/.test(text)) {
    return null;
  }
  if (!/[a-zA-Z\u0900-\u097F]/.test(text)) return null;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const hasDigit = /\d/.test(text);
  const hasComma = text.includes(",");
  const hasAddressWord = ADDRESS_WORD_RE.test(text);
  if (!hasComma && !hasDigit && !hasAddressWord) return null;
  if (!hasComma && !hasDigit && !(hasAddressWord && words.length >= 2)) return null;
  if (
    /\b(?:use|same|saved|profile|existing)\b[^,]{0,20}\baddress\b/i.test(text) &&
    !hasDigit &&
    !hasComma
  ) {
    return null;
  }
  return text;
}

const GREETING_REPLY = "Hey! What are you craving today?";
const GREETING_REPEAT_REPLY = "Hi again! What would you like to eat today?";
const EMPTY_CART_FOLLOWUP_REPLY =
  "I don't have an order pending yet — tell me what you'd like to eat (cuisine, dish, or budget) and I'll find safe options.";
const EMPTY_CART_ORDER_REPLY =
  "Your cart is empty. Add items to your cart before previewing or placing an order.";
const HUMAN_FALLBACK_REPLY =
  "I’m having a busy moment reaching the menu service, so I couldn’t finish that reply. Nothing changed in your cart or order — please try again in a few seconds.";
const GREETING_TOKEN_PATTERN =
  "hi+|hey+|hello+|helo|namaste|namaskar|salam|assalamualaikum|yo|hola|good (?:morning|afternoon|evening)|genie";
const GREETING_RE = new RegExp(`^(?:${GREETING_TOKEN_PATTERN})(?: (?:${GREETING_TOKEN_PATTERN}|there))*$`);

type SuccessfulAction = { name: ToolName; args: Record<string, unknown> };

function normalizeGreetingText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Narrow greeting-only detector: never matches messages with an ordering intent. */
function isGreetingMessage(text: string): boolean {
  const normalized = normalizeGreetingText(text);
  return normalized.length > 0 && normalized.length <= 40 && GREETING_RE.test(normalized);
}

function isGreetingLikeAssistant(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === GREETING_REPLY) return true;
  if (trimmed.length > 140) return false;
  if (!/^(hey|hi|hello|namaste)\b/i.test(trimmed)) return false;
  return /\b(craving|order|help|today|hungry|chahiye|batao)\b/i.test(trimmed);
}

function isBareConfirmMessage(text: string): boolean {
  return BARE_CONFIRM.test(text.trim());
}

/**
 * Normalize client history before it reaches the model:
 * - drops blank/whitespace assistant and user turns,
 * - collapses repeated greeting exchanges (e.g. repeated "Hey hi" after a greeting),
 * - joins consecutive user turns and drops exact duplicate consecutive user text.
 */
function sanitizeHistory(raw: IncomingMessage[]): IncomingMessage[] {
  const clean: IncomingMessage[] = [];
  for (const m of raw) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    if (typeof m.content !== "string") continue;
    const content = m.content.trim();
    if (!content) continue;
    clean.push({ role: m.role, content });
  }

  const hasLaterNonGreetingUser = (idx: number) =>
    clean.slice(idx + 1).some((m) => m.role === "user" && !isGreetingMessage(m.content));

  const kept: IncomingMessage[] = [];
  let seenGreetingUser = false;
  for (let i = 0; i < clean.length; i++) {
    const m = clean[i];
    if (m.role === "user" && isGreetingMessage(m.content)) {
      if (seenGreetingUser && hasLaterNonGreetingUser(i)) {
        // Repeated greeting noise: drop this turn and its canned greeting reply.
        if (
          clean[i + 1]?.role === "assistant" &&
          isGreetingLikeAssistant(clean[i + 1].content)
        ) {
          i++;
        }
        continue;
      }
      seenGreetingUser = true;
    }
    kept.push(m);
  }

  const out: IncomingMessage[] = [];
  for (const m of kept) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) {
      if (m.role === "user") {
        if (prev.content.toLowerCase() === m.content.toLowerCase()) continue;
        if (isGreetingMessage(prev.content) && isGreetingMessage(m.content)) continue;
        out[out.length - 1] = { role: "user", content: `${prev.content}\n${m.content}` };
      } else {
        out[out.length - 1] = { role: "assistant", content: m.content };
      }
      continue;
    }
    out.push(m);
  }
  return out.slice(-20);
}

/** Detect assistant claims of cart/order mutations that no successful tool supports. */
function hasPhantomClaim(text: string, successes: SuccessfulAction[]): boolean {
  if (!text.trim()) return false;
  if (CART_CLAIM_RE.test(text) && !successes.some((s) => s.name === "add_to_cart")) return true;
  if (ORDER_PLACED_CLAIM_RE.test(text) && !successes.some((s) => s.name === "place_order")) return true;
  return false;
}

/** Trim redundant history tokens, especially on deterministic follow-up turns. */
function trimHistoryForLlm(
  history: IncomingMessage[],
  opts: { followUp?: boolean } = {}
): IncomingMessage[] {
  const maxMessages = opts.followUp ? 6 : 12;
  const maxAssistantChars = opts.followUp ? 480 : 1200;
  return history.slice(-maxMessages).map((m) => {
    if (m.role === "assistant" && m.content.length > maxAssistantChars) {
      return {
        role: m.role,
        content: `${m.content.slice(0, maxAssistantChars).trimEnd()}…`,
      };
    }
    return m;
  });
}

/** Normalized cache key for get_menu within a single chat turn. */
function menuCacheKey(args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of [
    "restaurantId",
    "diet",
    "spiceLevel",
    "allergen_safety",
    "max_price",
    "spice_level",
    "min_spice_level",
    "max_items",
  ]) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    normalized[key] = typeof val === "string" ? val.trim().toLowerCase() : val;
  }
  return JSON.stringify(
    Object.keys(normalized)
      .sort()
      .map((k) => [k, normalized[k]])
  );
}

/** Normalized cache key for search_restaurants (diet words stripped). */
function searchCacheKey(args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of [
    "query",
    "cuisine",
    "maxPrice",
    "minRating",
    "maxEtaMinutes",
    "diet",
    "spiceLevel",
    "city",
    "openOnly",
  ]) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    if (key === "query" || key === "cuisine") {
      const cleaned = stripDietaryWords(val);
      if (cleaned) normalized[key] = cleaned.toLowerCase();
    } else {
      normalized[key] = typeof val === "string" ? val.trim().toLowerCase() : val;
    }
  }
  return JSON.stringify(
    Object.keys(normalized)
      .sort()
      .map((k) => [k, normalized[k]])
  );
}

export async function POST(req: Request) {
  const authUser = await getAuthUser(req);
  if (!authUser) {
    return new Response(JSON.stringify({ error: "unauthorized", message: "Authentication required." }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  let user = authUser;

  let chain: ReturnType<typeof getProviderChain>;
  try {
    chain = getProviderChain();
  } catch (err) {
    return new Response(
      JSON.stringify({ error: "llm_not_configured", message: (err as Error).message }),
      { status: 503, headers: { "content-type": "application/json" } }
    );
  }
  if (!chain.length) {
    return new Response(
      JSON.stringify({
        error: "llm_not_configured",
        message: "LLM provider not configured: set NVIDIA_API_KEY, GEMINI_API_KEY, or GROQ_API_KEY in .env.local.",
      }),
      { status: 503, headers: { "content-type": "application/json" } }
    );
  }

  let body: { messages?: IncomingMessage[]; priorTurn?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return new Response(JSON.stringify({ error: "invalid_json", message: "Request body must be valid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const rawMessages = Array.isArray(body.messages) ? body.messages.slice(-40) : [];
  const history = sanitizeHistory(rawMessages);
  if (!history.length || history[history.length - 1].role !== "user") {
    return new Response(JSON.stringify({ error: "invalid_messages", message: "A user message is required." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  const latestUserText = history[history.length - 1].content;
  let prevAssistantMsg = "";
  let prevAssistantIndex = -1;
  for (let i = history.length - 2; i >= 0; i--) {
    if (history[i].role === "assistant") {
      prevAssistantMsg = history[i].content;
      prevAssistantIndex = i;
      break;
    }
  }

  type MealWeightAction =
    | { kind: "clarify"; constraints: MealWeightConstraints; originalText: string }
    | {
        kind: "resolve";
        weight: "light" | "heavy";
        constraints: MealWeightConstraints;
        originalText: string;
      };
  const historyPendingMealWeightOriginal = (() => {
    if (prevAssistantIndex < 0) return null;
    if (!isMealWeightClarificationText(prevAssistantMsg)) return null;
    for (let i = prevAssistantIndex - 1; i >= 0; i--) {
      if (history[i].role !== "user") continue;
      const cleaned = sanitizeMealWeightOriginal(history[i].content);
      if (cleaned) return cleaned;
    }
    return null;
  })();
  const directMealWeightQuery = detectMealWeightQuery(latestUserText);
  let mealWeightAction: MealWeightAction | null = null;
  if (directMealWeightQuery) {
    const originalText = sanitizeMealWeightOriginal(latestUserText);
    if (directMealWeightQuery.explicitWeight) {
      mealWeightAction = {
        kind: "resolve",
        weight: directMealWeightQuery.explicitWeight,
        constraints: directMealWeightQuery.constraints,
        originalText,
      };
    } else {
      mealWeightAction = {
        kind: "clarify",
        constraints: directMealWeightQuery.constraints,
        originalText,
      };
    }
  } else {
    const choice = detectMealWeightChoice(latestUserText);
    if (choice) {
      const priorPending = sanitizeMealWeightPending(body.priorTurn);
      const pendingOriginal =
        priorPending?.originalText ||
        historyPendingMealWeightOriginal ||
        peekMealWeightPending(user.id)?.originalText ||
        "";
      const pendingConstraints = pendingOriginal
        ? parseMealWeightConstraints(pendingOriginal)
        : null;
      if (pendingOriginal && pendingConstraints) {
        mealWeightAction = {
          kind: "resolve",
          weight: choice,
          constraints: pendingConstraints,
          originalText: pendingOriginal,
        };
      }
    }
  }
  // Pending clarification memory is short-lived and per-user; new broad
  // queries replace it, resolved/unrelated turns clear it.
  if (mealWeightAction?.kind === "clarify") {
    rememberMealWeightPending(user.id, mealWeightAction.originalText);
  } else {
    clearMealWeightPending(user.id);
  }

  const hasSavedAddress = hasUsableDeliveryAddress(user.address);
  const addressPending =
    !hasSavedAddress && ADDRESS_FOLLOWUP_CUE_RE.test(prevAssistantMsg);
  const explicitAddressLead =
    !hasSavedAddress &&
    !addressPending &&
    EXPLICIT_ADDRESS_LEAD_RE.test(latestUserText.trim());
  const parsedAddressReply =
    addressPending || explicitAddressLead
      ? parseDeliveryAddressReply(latestUserText)
      : null;
  const greetingFastPath = isGreetingMessage(latestUserText);
  const repeatedGreetingFastPath =
    greetingFastPath &&
    history
      .slice(0, -1)
      .some((m) => m.role === "assistant" && isGreetingLikeAssistant(m.content));
  const emptyCartFollowupFastPath =
    !greetingFastPath &&
    isBareConfirmMessage(latestUserText) &&
    isGreetingLikeAssistant(prevAssistantMsg);
  const fastPath = greetingFastPath
    ? "greeting"
    : emptyCartFollowupFastPath
    ? "empty_cart_followup"
    : undefined;
  const cancelIntent =
    fastPath || mealWeightAction
      ? null
      : classifyCancelIntent(latestUserText, prevAssistantMsg);
  let orderFlowIntent =
    fastPath || cancelIntent || mealWeightAction
      ? null
      : classifyOrderFlowIntent(latestUserText, prevAssistantMsg);
  const followupPlan =
    fastPath ||
    cancelIntent ||
    orderFlowIntent ||
    parsedAddressReply ||
    addressPending ||
    mealWeightAction
      ? null
      : resolveFollowupPlan(user.id, latestUserText, prevAssistantMsg, body.priorTurn);
  // "order it" with no referenced dish acts on the current cart (falls back to
  // empty-cart guidance when there is nothing to order).
  if (
    !fastPath &&
    !orderFlowIntent &&
    !followupPlan &&
    ORDER_IT_ONLY_RE.test(latestUserText.trim())
  ) {
    orderFlowIntent = "place";
  }
  const priorMenuContext = followupPlan?.context ?? null;
  const buildTurnSystemPrompt = async () => {
    const base = await buildAgentSystemPrompt(user);
    return priorMenuContext
      ? `${base}\n\n${priorMenuPromptBlock(priorMenuContext, followupPlan)}`
      : base;
  };

  const encoder = new TextEncoder();
  const clientAbort = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closeCalled = false;
  let enqueueFailed = false;
  let doneEmitted = false;
  const clearHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };
  const onReqAbort = () => {
    clientAbort.abort();
    clearHeartbeat();
  };
  if (req.signal.aborted) onReqAbort();
  else req.signal.addEventListener("abort", onReqAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendRaw = (chunk: string) => {
        if (closeCalled || enqueueFailed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          enqueueFailed = true;
          clearHeartbeat();
          return false;
        }
      };
      const send = (event: Record<string, unknown>) => {
        if (closeCalled || enqueueFailed) return false;
        return sendRaw(`data: ${JSON.stringify(event)}\n\n`);
      };
      let sentAnyText = false;
      let stateChangedInTurn = false;
      const sendText = (text: string) => {
        if (!text) return false;
        sentAnyText = true;
        return send({ type: "text", text });
      };
      const sendDone = () => {
        if (doneEmitted) return;
        doneEmitted = true;
        send({ type: "done" });
      };
      const safeClose = () => {
        if (closeCalled) return;
        closeCalled = true;
        clearHeartbeat();
        req.signal.removeEventListener("abort", onReqAbort);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };

      const inr = (value: number) => `₹${Math.round(value).toLocaleString("en-IN")}`;
      const cleanOrderLabel = (value: unknown, maxChars = 120): string => {
        if (typeof value !== "string") return "";
        const stripped = value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        if (!stripped) return "";
        return sanitizeUntrustedText(stripped).slice(0, maxChars).trim();
      };
      const formatPreviewReply = (raw: Record<string, any>): string => {
        const items = Array.isArray(raw.items) ? raw.items : [];
        const lines: string[] = [];
        for (const entry of items.slice(0, 20)) {
          if (!entry || typeof entry !== "object") continue;
          const item = entry as Record<string, any>;
          const name = cleanOrderLabel(item.name, 120);
          if (!name) continue;
          const qty = Math.max(1, Math.round(Number(item.quantity) || 1));
          const rawLineTotal = Number(item.lineTotal);
          const lineTotal = Number.isFinite(rawLineTotal)
            ? rawLineTotal
            : (Number(item.unitPrice) || 0) * qty;
          const unitPrice = Number(item.unitPrice);
          lines.push(
            `- ${qty} × ${name} — ${inr(lineTotal)}${
              Number.isFinite(unitPrice) ? ` (${inr(unitPrice)} each)` : ""
            }`
          );
        }
        const restaurantName =
          cleanOrderLabel(raw.restaurant?.name, 120) || "your restaurant";
        const rawTotal = Number(raw.totalAmount ?? raw.grandTotal ?? 0);
        const total = Number.isFinite(rawTotal) ? rawTotal : 0;
        const eta = Number(raw.etaMinutes ?? 0);
        const address = cleanOrderLabel(raw.deliveryAddress, 180);
        const highValue = raw.requiresHighValueConfirm === true || total > 2000;
        const parts = [`Here's your order preview from ${restaurantName}:`];
        if (lines.length) parts.push(lines.join("\n"));
        const summaryBits = [`Total: ${inr(total)}`];
        if (Number.isFinite(eta) && eta > 0) summaryBits.push(`ETA ${Math.round(eta)} min`);
        if (!address || address.toLowerCase() === DELIVERY_ADDRESS_REQUIRED.toLowerCase()) {
          summaryBits.push(DELIVERY_ADDRESS_REQUIRED);
        } else {
          summaryBits.push(`Deliver to: ${address}`);
        }
        parts.push(summaryBits.join(" · "));
        if (highValue) {
          parts.push(
            `Orders above ₹2,000 require a second explicit confirmation. Reply "yes, confirm this order above ₹2,000" (or tap Confirm & Place Order twice in Live Cart) to place it.`
          );
        } else {
          parts.push(
            `Reply "yes" or "confirm" to place it — the single-use confirmation is held for 5:00.`
          );
        }
        return parts.join("\n\n");
      };
      const formatHighValuePendingReply = (total: number): string => {
        const totalText =
          Number.isFinite(total) && total > 0 ? ` (total ${inr(total)})` : "";
        return `Orders above ₹2,000 require a second explicit confirmation${totalText}. Reply "yes, confirm this order above ₹2,000" or tap Confirm & Place Order twice in Live Cart to place it. Your order has not been placed yet.`;
      };
      const formatMealWeightReply = (
        result: MealWeightSearchResult,
        constraints: MealWeightConstraints,
        weight: "light" | "heavy"
      ): string => {
        const label =
          weight === "heavy" ? "heavy full-meal" : "light snack / tiffin";
        const budgetText = `under ${inr(constraints.maxPrice)}`;
        const dietText = constraints.requestedDiet
          ? ` (${constraints.requestedDiet === "nonveg" ? "non-veg" : constraints.requestedDiet})`
          : "";
        const avoidText = constraints.avoidAllergens.length
          ? ` · no ${constraints.avoidAllergens
              .map((a) => a.replace(/_/g, " "))
              .join(", ")}`
          : "";
        if (!result.matches.length) {
          return `No safe ${label} options fit ${budgetText}${dietText}${avoidText} at open restaurants in ${result.city} while keeping your diet and allergen guards. Try raising your budget a little or pick the other meal type — I won't loosen diet or allergen safety.`;
        }
        type BaseSummary = {
          min: number;
          max: number;
          count: number;
          restaurants: Set<string>;
        };
        const byBase = new Map<string, BaseSummary>();
        for (const match of result.matches) {
          const price = Number(match.recommendation.price ?? 0);
          const current = byBase.get(match.baseName) ?? {
            min: price,
            max: price,
            count: 0,
            restaurants: new Set<string>(),
          };
          current.min = Math.min(current.min, price);
          current.max = Math.max(current.max, price);
          current.count += 1;
          current.restaurants.add(match.restaurantName);
          byBase.set(match.baseName, current);
        }
        const lines = Array.from(byBase.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, summary]) => {
            const range =
              summary.min === summary.max
                ? inr(summary.min)
                : `${inr(summary.min)}–${inr(summary.max)}`;
            return `- ${name} — ${range} (${summary.count} ${
              summary.count === 1 ? "option" : "options"
            } at ${summary.restaurants.size} ${
              summary.restaurants.size === 1 ? "restaurant" : "restaurants"
            })`;
          });
        const count = result.matches.length;
        return `Found all ${count} safe ${label} ${
          count === 1 ? "option" : "options"
        } ${budgetText}${dietText}${avoidText} across ${result.restaurantCount} open ${
          result.restaurantCount === 1 ? "restaurant" : "restaurants"
        } in ${result.city}:\n\n${lines.join(
          "\n"
        )}\n\nAll ${count} matched ${
          count === 1 ? "dish is" : "dishes are"
        } shown below — tap Add on any card or ask me to add one.`;
      };
      const formatPlacedReply = (
        order: Record<string, any> | null | undefined
      ): string => {
        if (!order || typeof order.id !== "string" || !order.id) {
          return "Order confirmed. Check Live Orders for the committed receipt.";
        }
        const restaurantName =
          cleanOrderLabel(order.restaurantName, 120) || "your restaurant";
        const rawTotal = Number(order.totalAmount);
        const total = Number.isFinite(rawTotal) ? rawTotal : 0;
        const eta = Number(order.etaMinutes ?? 0);
        const shortId = ` Order #${order.id.slice(0, 8)} confirmed.`;
        const etaPart =
          Number.isFinite(eta) && eta > 0 ? ` ETA ${Math.round(eta)} min.` : "";
        const rawItems = Array.isArray(order.items) ? order.items : [];
        const itemLines: string[] = [];
        for (const entry of rawItems.slice(0, 20)) {
          if (!entry || typeof entry !== "object") continue;
          const item = entry as Record<string, any>;
          const name = cleanOrderLabel(item.name, 120);
          if (!name) continue;
          const qty = Math.max(1, Math.round(Number(item.quantity) || 1));
          const lineRaw = Number(item.lineTotal);
          const lineTotal = Number.isFinite(lineRaw)
            ? lineRaw
            : (Number(item.unitPrice) || 0) * qty;
          const unitPrice = Number(item.unitPrice);
          itemLines.push(
            `- ${qty} × ${name} — ${inr(lineTotal)}${
              Number.isFinite(unitPrice) ? ` (${inr(unitPrice)} each)` : ""
            }`
          );
        }
        const header = `Order placed at ${restaurantName} — ${inr(total)}.${shortId}${etaPart}`;
        return itemLines.length ? `${header}\n\n${itemLines.join("\n")}` : header;
      };
      const sanitizeAllergens = (raw: Record<string, any>): string[] =>
        Array.isArray(raw.allergens)
          ? raw.allergens
              .filter((a: unknown): a is string => typeof a === "string" && a.trim().length > 0)
              .map((a: string) => sanitizeUntrustedText(a).trim().slice(0, 24))
              .filter(Boolean)
              .slice(0, 4)
          : [];
      const recommendationFromRaw = (
        raw: Record<string, any>,
        ctx: { restaurantId?: string; restaurantName?: string }
      ): DishRecommendation | null => {
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        const name = cleanOrderLabel(raw.name, 120);
        if (!id || !name) return null;
        const priceNum = Number(raw.price);
        const price = Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum) : null;
        const allergens = sanitizeAllergens(raw);
        const eta = Number(raw.etaMinutes);
        const rawVeg = typeof raw.vegType === "string" ? raw.vegType : undefined;
        const rawJain = typeof raw.jainFriendly === "boolean" ? raw.jainFriendly : undefined;
        const rawSpice = Number(raw.spiceLevel);
        const restaurantId =
          ctx.restaurantId ??
          (typeof raw.restaurantId === "string" ? raw.restaurantId : "");
        if (!restaurantId) return null;
        return {
          id,
          name,
          price,
          ...(rawVeg ? { vegType: rawVeg } : {}),
          ...(typeof rawJain === "boolean" ? { jainFriendly: rawJain } : {}),
          ...(Number.isFinite(rawSpice) && rawSpice > 0
            ? { spiceLevel: Math.min(5, Math.round(rawSpice)) }
            : {}),
          ...(allergens.length ? { allergens } : {}),
          ...(Number.isFinite(eta) && eta > 0 ? { etaMinutes: Math.round(eta) } : {}),
          restaurantId,
          ...(ctx.restaurantName ? { restaurantName: ctx.restaurantName } : {}),
        };
      };
      const rawMenuDishes = (rawResult: unknown): Record<string, any>[] => {
        if (!rawResult || typeof rawResult !== "object") return [];
        const list = (rawResult as any).dishes;
        if (!Array.isArray(list)) return [];
        return list.filter(
          (item: unknown): item is Record<string, any> =>
            Boolean(item) && typeof item === "object"
        );
      };
      const recommendationsFor = (
        ctx: PriorMenuContext,
        rawResult: unknown,
        orderedDishes?: PriorMenuDish[],
        opts?: { category?: "veg" | "egg" | "nonveg" | null; restrictToOrdered?: boolean }
      ): DishRecommendation[] => {
        const rawDishes =
          rawResult && typeof rawResult === "object" && Array.isArray((rawResult as any).dishes)
            ? ((rawResult as any).dishes as unknown[])
            : [];
        const rawById = new Map<string, Record<string, any>>();
        for (const item of rawDishes) {
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, any>;
          if (typeof obj.id === "string") rawById.set(obj.id, obj);
        }
        const source: PriorMenuDish[] = [];
        const seenIds = new Set<string>();
        const seenSlugs = new Set<string>();
        const push = (dish: PriorMenuDish | undefined) => {
          if (!dish || !dish.isSafeForUser || seenIds.has(dish.id)) return;
          const raw = rawById.get(dish.id) ?? {};
          const vegType = typeof raw.vegType === "string" ? raw.vegType : dish.vegType;
          if (opts?.category && vegType !== opts.category) return;
          const slug = baseDishSlug(dish.name);
          if (slug && seenSlugs.has(slug)) return;
          seenIds.add(dish.id);
          if (slug) seenSlugs.add(slug);
          source.push(dish);
        };
        if (orderedDishes?.length) orderedDishes.forEach(push);
        if (!opts?.restrictToOrdered) ctx.dishes.forEach(push);
        return source.slice(0, 6).map((d) => {
          const raw = rawById.get(d.id) ?? {};
          const allergens = sanitizeAllergens(raw);
          const eta = Number(raw.etaMinutes);
          const rawVeg = typeof raw.vegType === "string" ? raw.vegType : d.vegType;
          const rawJain =
            typeof raw.jainFriendly === "boolean" ? raw.jainFriendly : d.jainFriendly;
          const rawSpice = Number(raw.spiceLevel ?? d.spiceLevel);
          return {
            id: d.id,
            name: d.name,
            price: d.price,
            ...(rawVeg ? { vegType: rawVeg } : {}),
            ...(typeof rawJain === "boolean" ? { jainFriendly: rawJain } : {}),
            ...(Number.isFinite(rawSpice) && rawSpice > 0
              ? { spiceLevel: Math.min(5, Math.round(rawSpice)) }
              : {}),
            ...(allergens.length ? { allergens } : {}),
            ...(Number.isFinite(eta) && eta > 0 ? { etaMinutes: Math.round(eta) } : {}),
            restaurantId: ctx.restaurantId,
            ...(ctx.restaurantName ? { restaurantName: ctx.restaurantName } : {}),
          } satisfies DishRecommendation;
        });
      };
      const traceContextFor = (ctx: PriorMenuContext) => ({
        restaurantId: ctx.restaurantId,
        ...(ctx.restaurantName ? { restaurantName: ctx.restaurantName } : {}),
        dishNames: ctx.dishNames.slice(0, 30),
      });
      const traceExtrasFor = (
        ctx: PriorMenuContext,
        rawResult?: unknown,
        orderedDishes?: PriorMenuDish[],
        opts?: { category?: "veg" | "egg" | "nonveg" | null; restrictToOrdered?: boolean }
      ) => {
        const recommendations = recommendationsFor(ctx, rawResult, orderedDishes, opts);
        return {
          context: traceContextFor(ctx),
          ...(recommendations.length ? { recommendations } : {}),
        };
      };

      const RICE_FAMILY_RE = /\b(?:rice|biryani|pulao|khichdi)\b/i;
      const PAIRING_PREFERENCE = [
        "jeera rice",
        "aloo paratha",
        "dal makhani",
        "lemon rice",
        "paneer tikka salad",
        "quinoa salad",
        "sprouts chaat",
        "chole bhature",
        "gulab jamun",
        "rasmalai",
        "fruit custard",
        "chocolate brownie",
        "peanut chikki",
        "veg thali",
        "millet khichdi",
      ];
      const NON_RICE_PAIRING_PREFERENCE = PAIRING_PREFERENCE.filter(
        (base) => !RICE_FAMILY_RE.test(base)
      );
      const isStrictlySafeRaw = (raw: Record<string, any>): boolean => {
        if (!raw || typeof raw !== "object") return false;
        if (raw.isSafeForUser !== true) return false;
        if (!checkDietCompliance(user.diet, raw as any).allowed) return false;
        if (!checkAllergenCompliance(user.allergens, raw as any).allowed) return false;
        return true;
      };
      const isStrictlySafeCtxDish = (dish: PriorMenuDish): boolean => {
        if (!dish || !dish.isSafeForUser) return false;
        if (!checkDietCompliance(user.diet, dish as any).allowed) return false;
        if (!checkAllergenCompliance(user.allergens, dish as any).allowed) return false;
        return true;
      };
      /**
       * Safe accompaniment suggestions attached AFTER a successful add only.
       * Strictly profile-filtered (diet + allergens), excluded the added dish
       * and every variant of its base, prefers complementary sides, and keeps
       * rice out when the added dish is itself rice/biryani.
       */
      const pairingsFor = (
        added: { id?: string; name?: string } | null | undefined,
        menu: {
          restaurantId?: string;
          restaurantName?: string;
          rawDishes?: Record<string, any>[];
          ctxDishes?: PriorMenuDish[];
        },
        limit = 2
      ): DishRecommendation[] => {
        if (!added?.id && !added?.name) return [];
        const addedSlug = baseDishSlug(added.name ?? "");
        const addedIsRice = Boolean(addedSlug) && RICE_FAMILY_RE.test(addedSlug);
        const prefList = addedIsRice ? NON_RICE_PAIRING_PREFERENCE : PAIRING_PREFERENCE;
        type Candidate = { dish: DishRecommendation; base: string; score: number };
        const byBase = new Map<string, Candidate>();
        const consider = (raw: Record<string, any>) => {
          const id = typeof raw.id === "string" ? raw.id.trim() : "";
          const name = cleanOrderLabel(raw.name, 120);
          if (!id || !name) return;
          if (added?.id && id === added.id) return;
          const base = baseDishSlug(name);
          if (!base) return;
          if (addedSlug && base === addedSlug) return;
          if (addedIsRice && RICE_FAMILY_RE.test(base)) return;
          const rec = recommendationFromRaw(raw, {
            restaurantId: menu.restaurantId,
            restaurantName: menu.restaurantName,
          });
          if (!rec) return;
          const prefIndex = prefList.indexOf(base);
          const score = (prefIndex >= 0 ? 1000 - prefIndex : 0) + Number(raw.rating ?? 0);
          const existing = byBase.get(base);
          if (!existing || score > existing.score) {
            byBase.set(base, { dish: rec, base, score });
          }
        };
        const raws = (menu.rawDishes ?? []).filter(
          (item): item is Record<string, any> => Boolean(item) && typeof item === "object"
        );
        if (raws.length) {
          for (const raw of raws) {
            if (!isStrictlySafeRaw(raw)) continue;
            consider(raw);
          }
        } else {
          for (const dish of menu.ctxDishes ?? []) {
            if (!isStrictlySafeCtxDish(dish)) continue;
            consider({
              id: dish.id,
              name: dish.name,
              price: dish.price,
              vegType: dish.vegType,
              jainFriendly: dish.jainFriendly,
              spiceLevel: dish.spiceLevel,
              rating: dish.rating,
              isSafeForUser: dish.isSafeForUser,
            });
          }
        }
        const chosen: Candidate[] = [];
        const chosenBases = new Set<string>();
        for (const base of prefList) {
          const match = byBase.get(base);
          if (!match || chosenBases.has(base)) continue;
          chosen.push(match);
          chosenBases.add(base);
          if (chosen.length >= limit) break;
        }
        if (chosen.length < limit) {
          const rest = Array.from(byBase.values())
            .filter((c) => !chosenBases.has(c.base))
            .sort(
              (a, b) =>
                b.score - a.score || a.dish.name.localeCompare(b.dish.name)
            );
          for (const candidate of rest) {
            chosen.push(candidate);
            chosenBases.add(candidate.base);
            if (chosen.length >= limit) break;
          }
        }
        return chosen.slice(0, limit).map((c) => c.dish);
      };
      const diversifyByBaseSlug = (
        dishes: PriorMenuDish[],
        limit: number
      ): PriorMenuDish[] => {
        const seen = new Set<string>();
        const out: PriorMenuDish[] = [];
        for (const dish of dishes) {
          const slug = baseDishSlug(dish.name) || dish.id;
          if (seen.has(slug)) continue;
          seen.add(slug);
          out.push(dish);
          if (out.length >= limit) break;
        }
        return out;
      };
      const formatDishBullet = (dish: PriorMenuDish): string => {
        const meta: string[] = [];
        if (dish.price != null) meta.push(inr(dish.price));
        if (dish.vegType === "veg") meta.push(dish.jainFriendly ? "veg · Jain" : "veg");
        else if (dish.vegType === "egg") meta.push("contains egg");
        else if (dish.vegType === "nonveg") meta.push("non-veg");
        if (dish.rating != null && dish.rating > 0) {
          meta.push(`rating ${Number(dish.rating).toFixed(1)}`);
        }
        if (dish.spiceLevel != null && dish.spiceLevel > 0) {
          meta.push(`spice ${dish.spiceLevel}/5`);
        }
        return `- ${dish.name}${meta.length ? ` — ${meta.join(" · ")}` : ""}`;
      };
      const parseToolError = (resultText: string, fallbackCode = "GUARDRAIL_REJECTED") => {
        try {
          const parsed = JSON.parse(resultText);
          return {
            code: typeof parsed?.error === "string" ? parsed.error : fallbackCode,
            message:
              typeof parsed?.message === "string" && parsed.message.trim()
                ? parsed.message.trim()
                : "That action was blocked by a safety guardrail.",
          };
        } catch {
          return { code: fallbackCode, message: "That action was blocked by a safety guardrail." };
        }
      };
      const formatAlternatives = (ctx: PriorMenuContext, excludeId?: string) => {
        const alts = rankMenuDishesForRequest(ctx.dishes, "")
          .filter((d) => d.id !== excludeId)
          .slice(0, 3);
        return alts
          .map((d) => `${d.name}${d.price != null ? ` (${inr(d.price)})` : ""}`)
          .join(", ");
      };

      /**
       * Deterministic follow-up handler: fresh get_menu on the active
       * restaurant, multi-dish/typo-tolerant matching, guarded add_to_cart /
       * refusal replies, and category-aware discovery ("suggest some crazy
       * non-veg dishes"). Keeps dish follow-ups locked to the active menu.
       */
      const runDeterministicFollowup = async (plan: FollowupPlan): Promise<string | null> => {
        const restaurantId = plan.context.restaurantId;

        // Discovery/recommendation request against the active prior menu.
        // Read-only: NEVER calls add_to_cart; "something else"/"different dish"
        // requests skip dishes already shown in the last reply or in the cart.
        if (plan.discovery) {
          const menuCall = await executeBoundTool(
            user,
            "get_menu",
            { restaurantId },
            { latestUserText }
          );
          if (menuCall.trace.isError) {
            send(menuCall.trace);
            const err = parseToolError(menuCall.resultText);
            return `I couldn't open that menu right now: ${err.message} (${err.code}). Nothing was changed in your cart.`;
          }
          const freshCtx = extractMenuContext(
            restaurantId,
            menuCall.rawResult ?? menuCall.resultText
          );
          if (freshCtx) rememberMenuContext(user.id, freshCtx);
          const ctxForDiscovery = freshCtx ?? plan.context;
          const rawResult = menuCall.rawResult ?? menuCall.resultText;
          const allSafeRanked = rankMenuDishesForRequest(
            ctxForDiscovery.dishes,
            latestUserText
          );
          // Exclude both full normalized names and base-dish slugs so a
          // variant of an already-shown/added dish never reappears as "other".
          const normalizeDishKey = (value: string) =>
            value
              .toLowerCase()
              .replace(/[^\p{L}\p{N}\s]+/gu, " ")
              .replace(/\s+/g, " ")
              .trim();
          const excludedIds = new Set<string>();
          const excludedKeys = new Set<string>();
          const excludedBaseSlugs = new Set<string>();
          if (plan.alternative) {
            for (const name of plan.excludeDishNames ?? []) {
              const key = normalizeDishKey(name);
              if (key) excludedKeys.add(key);
              const slug = baseDishSlug(name);
              if (slug) excludedBaseSlugs.add(slug);
            }
            try {
              const cartPayload = await getCartPayload(user);
              for (const item of cartPayload.items ?? []) {
                if (item.dishId) excludedIds.add(item.dishId);
                const key = normalizeDishKey(item.name ?? "");
                if (key) excludedKeys.add(key);
                const slug = baseDishSlug(item.name ?? "");
                if (slug) excludedBaseSlugs.add(slug);
              }
            } catch {
              // Cart lookup is best-effort; exclusions still use shown dishes.
            }
          }
          const safeRanked = plan.alternative
            ? allSafeRanked.filter(
                (d) =>
                  !excludedIds.has(d.id) &&
                  !excludedKeys.has(normalizeDishKey(d.name)) &&
                  !excludedBaseSlugs.has(baseDishSlug(d.name))
              )
            : allSafeRanked;
          const category = plan.requestedCategory;
          const restaurantName = ctxForDiscovery.restaurantName ?? "this restaurant";
          // Strict category-only primary picks (never mix veg sides into
          // non-veg discovery) diversified to one dish per base slug so menu
          // variants like 3x Chicken Kathi Roll never fill the list.
          const categoryPool = category
            ? safeRanked.filter((d) => d.vegType === category)
            : safeRanked;
          const primary = diversifyByBaseSlug(categoryPool, category ? 3 : 4);
          const primaryIds = new Set(primary.map((d) => d.id));
          const restSafe = safeRanked.filter((d) => !primaryIds.has(d.id));
          const orderedDishes = category
            ? [...primary, ...categoryPool.filter((d) => !primaryIds.has(d.id))]
            : [...primary, ...restSafe];
          send({
            ...menuCall.trace,
            ...traceExtrasFor(ctxForDiscovery, rawResult, orderedDishes, {
              category,
              restrictToOrdered: true,
            }),
          });
          if (plan.alternative && !primary.length) {
            return `I've already shown or added all the safe ${
              category === "nonveg"
                ? "non-veg "
                : category === "egg"
                ? "egg "
                : category === "veg"
                ? "veg "
                : ""
            }dishes at ${restaurantName} that fit your profile. Want me to check another restaurant instead? Your cart was not changed.`;
          }
          const categoryLabel =
            category === "nonveg"
              ? "non-veg"
              : category === "egg"
              ? "egg"
              : category === "veg"
              ? "veg"
              : null;
          if (category && !primary.length) {
            return `I couldn't find any ${categoryLabel} dishes at ${restaurantName} that are safe for your diet and allergens. Your cart was not changed.`;
          }
          if (!primary.length) {
            return `I couldn't find any safe dishes at ${restaurantName} for your profile. Your cart was not changed.`;
          }
          rememberDiscoveryDishes(
            user.id,
            restaurantId,
            primary.map((d) => d.name)
          );
          const lines: string[] = [];
          lines.push(
            categoryLabel
              ? `Here are ${plan.alternative ? "other " : ""}${categoryLabel} picks from ${restaurantName} that are safe for your profile:`
              : plan.alternative
              ? `Here are other safe options from ${restaurantName}:`
              : `Here are safe picks from ${restaurantName}:`
          );
          lines.push(...primary.map(formatDishBullet));
          lines.push("");
          lines.push(
            'Want me to add any of these? Just say "add <dish name>" or "order it".'
          );
          return lines.join("\n");
        }

        const targets: FollowupDishTarget[] = plan.matchedDishes.length
          ? plan.matchedDishes
          : plan.matchedDishName
          ? [
              {
                name: plan.matchedDishName,
                id: plan.matchedDishId,
                safe: plan.matchedDishSafe,
              },
            ]
          : [];
        if (!targets.length || (!plan.wantsAdd && !plan.isInquiry)) return null;

        const menuCall = await executeBoundTool(
          user,
          "get_menu",
          { restaurantId },
          { latestUserText, explicitNames: targets.map((t) => t.name) }
        );
        if (menuCall.trace.isError) {
          send(menuCall.trace);
          const err = parseToolError(menuCall.resultText);
          return `I couldn't open that menu right now: ${err.message} (${err.code}). Nothing was changed in your cart.`;
        }
        const freshCtx = extractMenuContext(
          restaurantId,
          menuCall.rawResult ?? menuCall.resultText
        );
        if (freshCtx) rememberMenuContext(user.id, freshCtx);
        const ctxForCheck = freshCtx ?? plan.context;
        send(
          freshCtx
            ? {
                ...menuCall.trace,
                ...traceExtrasFor(freshCtx, menuCall.rawResult ?? menuCall.resultText),
              }
            : menuCall.trace
        );

        const resolveFreshDish = (target: FollowupDishTarget): PriorMenuDish | null => {
          if (!freshCtx) return null;
          if (target.id) {
            const byId = freshCtx.dishes.find((d) => d.id === target.id);
            if (byId) return byId;
          }
          return findDishInMenu(freshCtx, target.name);
        };

        if (!plan.wantsAdd && plan.isInquiry) {
          const lines: string[] = [];
          for (const target of targets) {
            const freshDish = resolveFreshDish(target);
            if (!freshDish) {
              if (contextHasDishName(ctxForCheck, target.name)) {
                lines.push(
                  `- ${target.name}: I still have it from the last menu, but I couldn't verify it on the live menu just now. Nothing was added to your cart.`
                );
              } else {
                lines.push(
                  `- ${target.name}: I couldn't find it on the live menu, so nothing was added to your cart.`
                );
              }
              continue;
            }
            if (!freshDish.isSafeForUser) {
              const reason =
                freshDish.violations.join("; ") || "Not safe for your diet or allergen profile";
              const codes = new Set<string>();
              for (const violation of freshDish.violations.length
                ? freshDish.violations
                : [reason]) {
                const isAllergen =
                  /contains?\b|allerg|peanut|tree.?nut|dairy|gluten|soy|shellfish|egg|sesame/i.test(
                    violation
                  );
                const isDiet = /vegetarian|jain|meat|diet/i.test(violation);
                if (isAllergen) codes.add("ALLERGEN_VIOLATION");
                if (isDiet) codes.add("DIET_VIOLATION");
              }
              const codePart = codes.size ? ` (${[...codes].join(", ")})` : "";
              lines.push(
                `- ${freshDish.name} is not safe for your profile: ${reason}${codePart}.`
              );
              continue;
            }
            const facts = [
              freshDish.vegType === "veg"
                ? "vegetarian"
                : freshDish.vegType === "egg"
                ? "contains egg"
                : freshDish.vegType === "nonveg"
                ? "non-vegetarian"
                : null,
              freshDish.price != null ? `priced at ${inr(freshDish.price)}` : null,
              freshDish.spiceLevel ? `spice level ${freshDish.spiceLevel}/5` : null,
              "safe for your diet and allergen profile",
            ]
              .filter(Boolean)
              .join(", ");
            lines.push(
              `- ${freshDish.name} (${freshCtx?.restaurantName ?? "active menu"}): ${facts}.`
            );
          }
          if (lines.length === 1) {
            const single = lines[0].replace(/^- /, "");
            if (single.includes(" is not safe for your profile")) {
              const alts = freshCtx ? formatAlternatives(freshCtx) : "";
              return `${single} I haven't changed your cart.${
                alts
                  ? `\n\nSafe options from ${freshCtx?.restaurantName ?? "this menu"}: ${alts}.`
                  : ""
              }`;
            }
            return single;
          }
          return `Here is what I found on the live menu:\n${lines.join("\n")}`;
        }

        type AddOutcome = {
          ok: boolean;
          name: string;
          qty?: number;
          reason?: string;
          code?: string;
          missing?: "unverified" | "not_found";
          unsafe?: boolean;
          dishId?: string;
        };
        const outcomes: AddOutcome[] = [];
        let lastCartTotal: number | null = null;
        let lastCartEta = 0;
        const restaurantName =
          freshCtx?.restaurantName ?? plan.context.restaurantName ?? "this restaurant";
        const isSingle = targets.length === 1;

        for (const target of targets) {
          const freshDish = resolveFreshDish(target);
          if (!freshDish) {
            outcomes.push({
              ok: false,
              name: target.name,
              missing: contextHasDishName(ctxForCheck, target.name)
                ? "unverified"
                : "not_found",
            });
            continue;
          }
          let quantity = isSingle
            ? plan.quantity ?? target.quantity ?? 1
            : target.quantity ?? 1;
          if (!Number.isFinite(quantity) || quantity < 1) quantity = 1;
          quantity = Math.min(50, Math.trunc(quantity));

          if (!freshDish.isSafeForUser) {
            // Call the real add_to_cart guardrail so the exact refusal code /
            // message is returned before any cart mutation occurs.
            const rejected = await executeBoundTool(user, "add_to_cart", {
              dishId: freshDish.id,
              quantity,
            });
            send(rejected.trace);
            const err = parseToolError(rejected.resultText);
            outcomes.push({
              ok: false,
              name: freshDish.name,
              reason: err.message,
              code: err.code,
              unsafe: true,
              dishId: freshDish.id,
            });
            continue;
          }

          let addQty = quantity;
          if (isSingle && plan.quantityMode === "set" && plan.quantity != null) {
            const cartCall = await executeBoundTool(user, "view_cart", {});
            send(cartCall.trace);
            let existingQty = 0;
            let cartTotal: number | null = null;
            try {
              const parsedCart = JSON.parse(cartCall.resultText);
              if (Array.isArray(parsedCart?.items)) {
                for (const item of parsedCart.items) {
                  if (String(item?.dishId) === freshDish.id) {
                    existingQty = Number(item?.quantity) || 0;
                  }
                }
              }
              if (parsedCart?.totalAmount != null) {
                cartTotal = Number(parsedCart.totalAmount);
              }
            } catch {
              // Ignore malformed cart result.
            }
            if (existingQty >= plan.quantity) {
              const totalPart =
                cartTotal != null && Number.isFinite(cartTotal)
                  ? ` Your cart total is ${inr(cartTotal)}.`
                  : "";
              return `${freshDish.name} is already in your cart ×${existingQty} — nothing was changed.${totalPart}`;
            }
            addQty = plan.quantity - existingQty;
          }

          const added = await executeBoundTool(user, "add_to_cart", {
            dishId: freshDish.id,
            quantity: addQty,
          });
          if (added.trace.isError) {
            send(added.trace);
            const err = parseToolError(added.resultText);
            outcomes.push({
              ok: false,
              name: freshDish.name,
              reason: err.message,
              code: err.code,
              dishId: freshDish.id,
            });
            continue;
          }
          const addedPairings = pairingsFor(
            { id: freshDish.id, name: freshDish.name },
            {
              restaurantId,
              restaurantName,
              rawDishes: rawMenuDishes(menuCall.rawResult ?? menuCall.resultText),
              ctxDishes: ctxForCheck.dishes,
            },
            2
          );
          send(
            addedPairings.length
              ? { ...added.trace, pairings: addedPairings }
              : added.trace
          );
          try {
            const parsedCart = JSON.parse(added.resultText);
            const total = Number(parsedCart?.totalAmount ?? parsedCart?.grand_total);
            const eta = Number(parsedCart?.etaMinutes);
            if (Number.isFinite(total) && total > 0) lastCartTotal = total;
            if (Number.isFinite(eta) && eta > 0) lastCartEta = eta;
          } catch {
            // Ignore malformed cart result.
          }
          outcomes.push({ ok: true, name: freshDish.name, qty: addQty });
        }

        const successes = outcomes.filter((o) => o.ok);
        const failures = outcomes.filter((o) => !o.ok);
        const totalPart =
          lastCartTotal != null && Number.isFinite(lastCartTotal) && lastCartTotal > 0
            ? ` Cart total ${inr(lastCartTotal)}${
                lastCartEta > 0 ? `, ETA ${Math.round(lastCartEta)} min` : ""
              }.`
            : "";
        const formatFailureLine = (f: AddOutcome): string => {
          if (f.missing === "unverified") {
            return `${f.name}: couldn't verify it on the live menu just now`;
          }
          if (f.missing === "not_found") {
            return `couldn't find ${f.name} on the live menu`;
          }
          return `${f.name}: ${f.reason ?? "couldn't be added"}${f.code ? ` (${f.code})` : ""}`;
        };
        const singleFailureReply = (f: AddOutcome): string => {
          if (f.missing === "unverified") {
            return `I still have ${f.name} from the last menu, but I couldn't verify it on the live menu just now. Nothing was added to your cart — please try again in a moment.`;
          }
          if (f.missing === "not_found") {
            return `I couldn't find ${f.name} on the live menu, so nothing was added to your cart.`;
          }
          let text = `I can't add ${f.name} to your cart: ${f.reason ?? "blocked by a guardrail"}${
            f.code ? ` (${f.code})` : ""
          }. Your cart is unchanged.`;
          const alts = formatAlternatives(ctxForCheck, f.dishId);
          if (alts) {
            text += `\n\nSafe options from ${freshCtx?.restaurantName ?? "this menu"}: ${alts}.`;
          } else if (f.unsafe) {
            text += `\n\nNo safe dishes at ${freshCtx?.restaurantName ?? "this restaurant"} match your profile.`;
          }
          return text;
        };

        if (!successes.length) {
          if (isSingle && failures.length === 1) return singleFailureReply(failures[0]);
          const lines = failures.map((f) => `- ${formatFailureLine(f)}`);
          let text = `I couldn't add these items to your cart:\n${lines.join("\n")}\n\nYour cart is unchanged.`;
          const unsafeFailure = failures.find((f) => f.unsafe);
          const alts = unsafeFailure
            ? formatAlternatives(ctxForCheck, unsafeFailure.dishId)
            : formatAlternatives(ctxForCheck);
          if (alts) {
            text += `\n\nSafe options from ${freshCtx?.restaurantName ?? "this menu"}: ${alts}.`;
          }
          return text;
        }

        if (isSingle && !failures.length) {
          const only = successes[0];
          if (plan.quantityMode === "set" && plan.quantity != null) {
            return `Done — ${only.name} is now ×${plan.quantity} in your cart.${totalPart}`;
          }
          return `Added ${only.qty && only.qty > 1 ? `${only.qty} × ` : ""}${only.name} from ${restaurantName}.${totalPart}`;
        }

        const addedLines = successes.map(
          (o) => `- ${o.qty && o.qty > 1 ? `${o.qty} × ` : ""}${o.name}`
        );
        let text = `Added to your cart from ${restaurantName}:\n${addedLines.join("\n")}${
          totalPart ? `\n\n${totalPart.trim()}` : ""
        }`;
        if (failures.length) {
          text += `\n\nNot added:\n${failures
            .map((f) => `- ${formatFailureLine(f)}`)
            .join("\n")}\n\nNo other items were changed.`;
        }
        return text;
      };

      /**
       * Deterministic cart-level checkout flow: preview_order / place_order only.
       * NEVER calls add_to_cart and never re-adds dishes mentioned in history.
       * - preview/checkout: fresh preview_order + confirmation prompt.
       * - place my order: preview_order -> place_order directly when <= ₹2,000.
       * - > ₹2,000 always stops after preview and requires the explicit second
       *   confirmation (never auto-placed).
       * - yes/confirm after a preview reuses the pending cart-hashed
       *   confirmation_id; if none is valid (expired/changed/empty cart), it
       *   falls back to a fresh preview_order (empty cart -> EMPTY_CART).
       */
      const runDeterministicOrderFlow = async (
        intent: OrderFlowIntent
      ): Promise<string | null> => {
        const previewRaw = (call: { rawResult: unknown }): Record<string, any> =>
          call.rawResult && typeof call.rawResult === "object"
            ? (call.rawResult as Record<string, any>)
            : {};

        // Web/chat checkout gate: with items in the cart and no saved delivery
        // address, ask for a full address + landmark before preview/place.
        // Empty carts still fall through to preview_order's EMPTY_CART reply;
        // headless /mcp tools never pass through this web chat route.
        if (!hasUsableDeliveryAddress(user.address)) {
          let hasItems = false;
          try {
            const cartPayload = await getCartPayload(user);
            hasItems = cartPayload.items.length > 0;
          } catch {
            hasItems = false;
          }
          if (hasItems) return ADDRESS_REQUEST_REPLY;
        }

        if (intent === "preview") {
          const previewCall = await executeBoundTool(user, "preview_order", {});
          send(previewCall.trace);
          if (previewCall.trace.isError) {
            const err = parseToolError(previewCall.resultText);
            if (err.code === "EMPTY_CART") return EMPTY_CART_ORDER_REPLY;
            return `I couldn't preview your order: ${err.message} (${err.code}). Your cart is unchanged.`;
          }
          return formatPreviewReply(previewRaw(previewCall));
        }

        if (intent === "place") {
          const previewCall = await executeBoundTool(user, "preview_order", {});
          send(previewCall.trace);
          if (previewCall.trace.isError) {
            const err = parseToolError(previewCall.resultText);
            if (err.code === "EMPTY_CART") return EMPTY_CART_ORDER_REPLY;
            return `I couldn't place your order: ${err.message} (${err.code}). Your cart is unchanged.`;
          }
          const rawPreview = previewRaw(previewCall);
          const total = Number(rawPreview.totalAmount ?? 0);
          const highValue =
            rawPreview.requiresHighValueConfirm === true ||
            (Number.isFinite(total) && total > 2000);
          if (highValue) {
            return formatPreviewReply(rawPreview);
          }
          const confirmationId =
            typeof rawPreview.confirmation_id === "string"
              ? rawPreview.confirmation_id.trim()
              : typeof rawPreview.confirmationId === "string"
              ? rawPreview.confirmationId.trim()
              : "";
          if (!confirmationId) return formatPreviewReply(rawPreview);
          const placeCall = await executeBoundTool(user, "place_order", {
            confirmation_id: confirmationId,
          });
          send(placeCall.trace);
          if (placeCall.trace.isError) {
            const err = parseToolError(placeCall.resultText);
            return `I couldn't place your order: ${err.message} (${err.code}). Your cart is unchanged.`;
          }
          stateChangedInTurn = true;
          return formatPlacedReply((placeCall.rawResult as any)?.order);
        }

        // "confirm" / "confirm_high_value": reuse the pending single-use
        // confirmation bound to the exact current cart hash.
        const pending = await getPendingConfirmationForUser(user);
        if (!pending) {
          const previewCall = await executeBoundTool(user, "preview_order", {});
          send(previewCall.trace);
          if (previewCall.trace.isError) {
            const err = parseToolError(previewCall.resultText);
            if (err.code === "EMPTY_CART") return EMPTY_CART_ORDER_REPLY;
            return `I couldn't preview your order: ${err.message} (${err.code}). Nothing was placed.`;
          }
          return formatPreviewReply(previewRaw(previewCall));
        }

        const pendingHighValue =
          pending.requiresHighValueConfirm || pending.totalAmount > 2000;
        if (pendingHighValue && intent !== "confirm_high_value") {
          return formatHighValuePendingReply(pending.totalAmount);
        }

        const placeArgs: Record<string, unknown> = {
          confirmation_id: pending.confirmationId,
        };
        if (pendingHighValue && intent === "confirm_high_value") {
          placeArgs.confirm_high_value = true;
        }
        const placeCall = await executeBoundTool(user, "place_order", placeArgs);
        send(placeCall.trace);
        if (placeCall.trace.isError) {
          const err = parseToolError(placeCall.resultText);
          return `I couldn't place your order: ${err.message} (${err.code}). Your cart is unchanged.`;
        }
        stateChangedInTurn = true;
        return formatPlacedReply((placeCall.rawResult as any)?.order);
      };

      /**
       * Deterministic cancel fast path: cancels the latest order for this
       * authenticated user (or an explicitly named order/confirmation id)
       * through the exact cancel_order guardrail handler.
       */
      const runDeterministicCancel = async (
        intent: CancelIntent
      ): Promise<string> => {
        const args: Record<string, unknown> = {};
        if (intent.orderId) args.orderId = intent.orderId;
        else if (intent.confirmationId) args.confirmationId = intent.confirmationId;
        else if (intent.shortOrderId) {
          const resolved = await getOrderByShortIdForUser(user.id, intent.shortOrderId);
          if (resolved.ambiguous) {
            return `More than one order matches #${intent.shortOrderId}. Please share the full order id.`;
          }
          if (!resolved.order) {
            return `I couldn't find order #${intent.shortOrderId} for your account.`;
          }
          args.orderId = resolved.order.id;
        } else {
          const latest = await getLatestOrderForUser(user.id);
          if (!latest) return "You don't have any orders to cancel yet.";
          args.orderId = latest.id;
        }
        const call = await executeBoundTool(user, "cancel_order", args);
        send(call.trace);
        if (call.trace.isError) {
          const err = parseToolError(call.resultText);
          return `I couldn't cancel that order: ${err.message} (${err.code}).`;
        }
        stateChangedInTurn = true;
        const order = (call.rawResult as any)?.order;
        const id = typeof order?.id === "string" ? order.id.slice(0, 8) : "";
        return `Order${id ? ` #${id}` : ""} has been cancelled.`;
      };

      // Walk the provider chain on 429, 404 model_not_found, 5xx, empty completion, or TTFT timeout.
      let chainIndex = 0;
      const streamWithFallback = async function* (
        messages: ProviderMessage[],
        options?: { textOnly?: boolean }
      ): AsyncGenerator<ProviderEvent> {
        while (chainIndex < chain.length) {
          const current = chain[chainIndex];
          const next = chain[chainIndex + 1];
          try {
            for await (const event of current.stream(messages, {
              ...options,
              signal: clientAbort.signal,
              fallbackAvailable: Boolean(next),
            })) {
              if (clientAbort.signal.aborted) return;
              yield event;
            }
            return;
          } catch (err) {
            if (clientAbort.signal.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            const emptyCompletion = /empty_model_completion/i.test(msg);
            if ((!isFallbackError(err) && !emptyCompletion) || !next) throw err;
            const reason = (err as any)?.reason ?? (emptyCompletion ? "empty_completion" : "unknown");
            const status = (err as any)?.status ?? 0;
            console.warn(
              `[agent-provider] ${current.label} ${reason}${status ? ` (HTTP ${status})` : ""} (${msg}); falling back to ${next.label}`
            );
            chainIndex++;
            send({
              type: "meta",
              provider: next.label,
              fallbackFrom: current.label,
              fallbackTo: next.label,
              fallbackReason: reason,
              reason,
              status,
            });
          }
        }
      };

      try {
        // Emit meta + ping immediately at byte 0 so proxies/Safari start streaming right away.
        send({
          type: "meta",
          provider: chain[0].label,
          ...(fastPath ? { fastPath } : {}),
        });
        sendRaw(": ping\n\n");
        heartbeat = setInterval(() => {
          if (!closeCalled && !enqueueFailed) sendRaw(": ping\n\n");
        }, 8000);

        if (fastPath) {
          sendText(
            greetingFastPath
              ? repeatedGreetingFastPath
                ? GREETING_REPEAT_REPLY
                : GREETING_REPLY
              : EMPTY_CART_FOLLOWUP_REPLY
          );
          sendDone();
          return;
        }

        if (mealWeightAction) {
          if (mealWeightAction.kind === "clarify") {
            send({
              type: "options",
              options: MEAL_WEIGHT_OPTIONS,
              pendingClarification: {
                kind: "meal_weight",
                originalText: mealWeightAction.originalText,
              },
            });
            sendText(
              mealWeightClarificationText(
                mealWeightAction.constraints,
                user.diet
              )
            );
            sendDone();
            return;
          }
          const startedAt = Date.now();
          const result = await findMealWeightDishes(
            user,
            mealWeightAction.constraints,
            mealWeightAction.weight
          );
          const recommendations = result.matches.map((m) => m.recommendation);
          const argsBits = [
            `meal_weight: ${mealWeightAction.weight}`,
            `max_price: ${mealWeightAction.constraints.maxPrice}`,
            ...(mealWeightAction.constraints.requestedDiet
              ? [`diet: ${mealWeightAction.constraints.requestedDiet}`]
              : []),
            ...(mealWeightAction.constraints.avoidAllergens.length
              ? [
                  `avoid: ${mealWeightAction.constraints.avoidAllergens.join(
                    ","
                  )}`,
                ]
              : []),
          ];
          send({
            type: "tool_trace",
            name: "get_menu",
            argsSummary: argsBits.join(", "),
            result: {
              ok: true,
              mode: "meal_weight",
              weight: mealWeightAction.weight,
              maxPrice: mealWeightAction.constraints.maxPrice,
              city: result.city,
              restaurantCount: result.restaurantCount,
              matchCount: recommendations.length,
              uniqueDishNames: result.uniqueDishNames,
            },
            errorCode: null,
            isError: false,
            durationMs: Date.now() - startedAt,
            ...(recommendations.length ? { recommendations } : {}),
            recommendationScope: "meal_weight",
            recommendationWeight: mealWeightAction.weight,
          });
          sendText(
            formatMealWeightReply(
              result,
              mealWeightAction.constraints,
              mealWeightAction.weight
            )
          );
          sendDone();
          return;
        }

        if (cancelIntent) {
          const reply = await runDeterministicCancel(cancelIntent);
          sendText(reply);
          sendDone();
          return;
        }

        if (parsedAddressReply) {
          const savedAddress = parsedAddressReply;
          try {
            await db
              .update(users)
              .set({ address: savedAddress })
              .where(eq(users.id, user.id));
          } catch {
            sendText(
              "I couldn't save your delivery address just now. Please send your full address again."
            );
            sendDone();
            return;
          }
          user = { ...user, address: savedAddress };
          let hasCartItems = false;
          try {
            const cartPayload = await getCartPayload(user);
            hasCartItems = cartPayload.items.length > 0;
          } catch {
            hasCartItems = false;
          }
          if (!hasCartItems) {
            sendText(
              `Saved your delivery address: ${savedAddress}. Your cart is empty — add items to your cart and ask me to preview your order whenever you're ready.`
            );
            sendDone();
            return;
          }
          const previewReply = await runDeterministicOrderFlow("preview");
          sendText(
            `Saved your delivery address: ${savedAddress}.\n\n${
              previewReply ?? "Tell me what you'd like to order."
            }`
          );
          sendDone();
          return;
        }

        if (addressPending) {
          sendText(ADDRESS_RETRY_REPLY);
          sendDone();
          return;
        }

        if (orderFlowIntent) {
          const reply = await runDeterministicOrderFlow(orderFlowIntent);
          if (reply) {
            sendText(reply);
            sendDone();
            return;
          }
        }

        if (followupPlan) {
          const reply = await runDeterministicFollowup(followupPlan);
          if (reply) {
            sendText(reply);
            sendDone();
            return;
          }
        }

        const messages: ProviderMessage[] = [
          { role: "system", content: await buildTurnSystemPrompt() },
          ...trimHistoryForLlm(history, { followUp: Boolean(followupPlan) }).map(
            (m) => ({ role: m.role, content: m.content } as ProviderMessage)
          ),
        ];

        let previewCalledThisTurn = false;
        let correctionRetries = 0;
        let emittedVisibleText = false;
        const verifiedToolSummaries: string[] = [];
        const prevHighValuePrompt = (() => {
          const asksHighValue =
            /(?:above|over|>|exceeds?)\s*(?:₹|rs\.?|inr)?\s*2,?000|high[- ]value|second\s+confirmation/i.test(prevAssistantMsg) &&
            /(?:confirm|sure|proceed|place|go ahead|yes|\?)/i.test(prevAssistantMsg);
          if (!asksHighValue) return { asked: false, total: null as number | null };
          const amounts = [...prevAssistantMsg.matchAll(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)/gi)]
            .map((m) => Number(m[1].replace(/,/g, "")))
            .filter((n) => Number.isFinite(n) && n > 2000);
          return amounts.length
            ? { asked: true, total: Math.max(...amounts) as number | null }
            : { asked: false, total: null as number | null };
        })();
        const highValueSecondConfirmGranted =
          prevHighValuePrompt.asked && EXPLICIT_CONFIRM.test(latestUserText);
        let highValuePreviewTotal: number | null = null;
        const successes: SuccessfulAction[] = [];
        const menuCache = new Map<string, string>();
        const rawMenuByRestaurant = new Map<
          string,
          { restaurantName?: string; rawDishes: Record<string, any>[] }
        >();
        const verifiedDishIds = new Set<string>();
        let searchExecutedCount = 0;
        let lastSearchKey: string | null = null;
        let contextDirty = false;
        let committedPlacedOrder: Record<string, any> | null = null;
        let activeMenuCtxForTurn: PriorMenuContext | null = priorMenuContext;
        const recordShownInReply = (text: string) => {
          const ctx = activeMenuCtxForTurn;
          if (!ctx || !text.trim()) return;
          const mentioned = extractDishNamesFromText(ctx.dishNames, text);
          if (mentioned.length) {
            rememberDiscoveryDishes(user.id, ctx.restaurantId, mentioned);
          }
        };

        // Discovery/browse/filter turns are read-only. add_to_cart is only
        // allowed when the latest user message explicitly asks to add/select/
        // order a concrete dish (or confirms an add offer) — never on generic
        // browse/filter queries or "something else" alternative requests.
        const explicitDishAction = hasExplicitDishAction(latestUserText, prevAssistantMsg);
        const discoveryBrowseTurn =
          (isDiscoveryBrowseRequest(latestUserText) ||
            isVagueDiscoveryRequest(latestUserText)) &&
          !explicitDishAction;
        const canAddToCart =
          explicitDishAction || Boolean(followupPlan?.wantsAdd);

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          // Refresh trusted cart/history context only after a state-changing tool
          // (initial context is already fresh from before the loop).
          if (round > 0 && contextDirty) {
            messages[0] = { role: "system", content: await buildTurnSystemPrompt() };
            contextDirty = false;
          }

          let emittedToolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
          let roundText = "";
          for await (const event of streamWithFallback(compactOlderToolResults(messages))) {
            // Text emitted on tool-call rounds is speculative pre-tool narration;
            // suppress it so stale speculation never leaks into follow-up rounds.
            if (event.type === "text") {
              roundText += event.text;
            } else if (event.type === "tool_calls") {
              emittedToolCalls = event.calls;
            }
          }

          if (!emittedToolCalls.length) {
            // §1a: backend guard against phantom cart/order claims.
            if (hasPhantomClaim(roundText, successes)) {
              if (correctionRetries < 1) {
                correctionRetries++;
                messages.push({ role: "assistant", content: roundText });
                messages.push({
                  role: "user",
                  content: `[SERVER_GUARDRAIL] Your previous reply claimed a cart or order action without a successful matching tool call in this turn. Never claim an action unless the tool succeeded. ${await buildAgentContext(user)}\nGive one clean grounded reply now, or call the required tool.`,
                });
                continue;
              }
              const liveState = await buildAgentContext(user);
              sendText(`I couldn't verify that cart or order change — no matching tool call succeeded. Here is the live server state:\n\n${liveState}`);
              break;
            }
            if (roundText.trim()) {
              emittedVisibleText = true;
              recordShownInReply(roundText);
              sendText(roundText.trim());
              break;
            }
            // Tool-only round with no visible text: if this was the last round,
            // fall through to the bounded text-only synthesis turn below.
            if (round < MAX_TOOL_ROUNDS - 1) continue;
            break;
          }

          const toolMessages: ProviderMessage[] = [];
          for (const call of emittedToolCalls) {
            const rawArgs = { ...(call.arguments ?? {}) };
            delete rawArgs.user_id; // Never accept user_id from the LLM.
            const name = call.name as ToolName;

            // Bare confirmation ("works", "sure") means quantity=1, never carry over qty=2.
            if (name === "add_to_cart" && BARE_CONFIRM.test(latestUserText)) {
              rawArgs.quantity = 1;
            }

            if (!TOOL_NAMES.includes(name)) {
              const rejection = guardrailRejection("UNKNOWN_TOOL", `Tool ${call.name} is not available.`);
              const text = rejection.content[0].text;
              send({
                type: "tool_trace",
                name: call.name,
                argsSummary: summarizeArgs(call.name as ToolName, rawArgs),
                result: { error: "UNKNOWN_TOOL" },
                errorCode: "UNKNOWN_TOOL",
                isError: true,
                durationMs: 0,
              });
              toolMessages.push({ role: "tool", toolCallId: call.id, name: call.name, content: text });
              continue;
            }

            // Backend-enforced discovery firewall: search/browse/filter turns
            // may run read-only discovery/menu tools only. Never execute
            // add_to_cart without an explicit dish add/select/order request,
            // and never preview/place an existing cart on a discovery turn.
            const blockedDiscoveryAction =
              (name === "add_to_cart" && !canAddToCart) ||
              (discoveryBrowseTurn &&
                (name === "preview_order" || name === "place_order"));
            if (blockedDiscoveryAction) {
              const rejection = guardrailRejection(
                "DISCOVERY_READ_ONLY",
                name === "add_to_cart"
                  ? "This is a discovery/browse turn. Do NOT call add_to_cart unless the user explicitly asks to add, select, or order a specific dish or confirms a dish you presented. Present the verified safe options and ask which one they would like to add."
                  : "Discovery/browse requests are read-only. Do not call preview_order or place_order on this turn; only run search_restaurants, get_menu, or view_cart and present options."
              );
              toolMessages.push({
                role: "tool",
                toolCallId: call.id,
                name: call.name,
                content: rejection.content[0].text,
              });
              // Intentionally emit no tool_trace for a blocked discovery
              // mutation so the turn only exposes read-only discovery tools.
              continue;
            }

            // Dish-name follow-up grounding: keep the turn locked to the active
            // prior get_menu restaurant unless the user asked for another place.
            if (followupPlan && !followupPlan.asksOtherRestaurant) {
              const activeId = followupPlan.context.restaurantId;
              if (name === "search_restaurants") {
                const rejection = guardrailRejection(
                  "PRIOR_MENU_CHECK_REQUIRED",
                  `The active menu is restaurantId "${activeId}" from the previous get_menu. Do not call search_restaurants on this follow-up; use the already active restaurant menu (get_menu restaurantId "${activeId}") instead.`
                );
                const text = rejection.content[0].text;
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: JSON.parse(text),
                  errorCode: "PRIOR_MENU_CHECK_REQUIRED",
                  isError: true,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                continue;
              }
              if (name === "get_menu") {
                const requestedMenuId =
                  typeof rawArgs.restaurantId === "string" ? rawArgs.restaurantId.trim() : "";
                if (requestedMenuId !== activeId) {
                  const rejection = guardrailRejection(
                    "PRIOR_MENU_CHECK_REQUIRED",
                    `The active menu is restaurantId "${activeId}" from the previous get_menu. Stay on that menu and call get_menu with restaurantId "${activeId}" instead of switching restaurants.`
                  );
                  const text = rejection.content[0].text;
                  send({
                    type: "tool_trace",
                    name,
                    argsSummary: summarizeArgs(name, rawArgs),
                    result: JSON.parse(text),
                    errorCode: "PRIOR_MENU_CHECK_REQUIRED",
                    isError: true,
                    durationMs: 0,
                  });
                  toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                  continue;
                }
                // Fetch the full menu (no narrowing filters) so a cached dish can
                // never be hidden from the follow-up check.
                for (const key of Object.keys(rawArgs)) {
                  if (key !== "restaurantId") delete rawArgs[key];
                }
              }
            }

            // Web/chat delivery-address gate for model-initiated checkout tools.
            if (
              (name === "preview_order" || name === "place_order") &&
              !hasUsableDeliveryAddress(user.address)
            ) {
              let hasCartItems = false;
              try {
                const cartPayload = await getCartPayload(user);
                hasCartItems = cartPayload.items.length > 0;
              } catch {
                hasCartItems = false;
              }
              if (hasCartItems) {
                const rejection = guardrailRejection(
                  "DELIVERY_ADDRESS_REQUIRED",
                  "Delivery address required before previewing or placing an order. Ask the customer for their full delivery address with Flat/House, Street/Area, and a nearby landmark first."
                );
                const text = rejection.content[0].text;
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: JSON.parse(text),
                  errorCode: "DELIVERY_ADDRESS_REQUIRED",
                  isError: true,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                continue;
              }
            }

            if (name === "preview_order") previewCalledThisTurn = true;

            // Backend-enforced mandatory preview gate (never prompts alone).
            if (name === "place_order" && previewCalledThisTurn) {
              const rejection = guardrailRejection(
                "PREVIEW_GATE_VIOLATION",
                "Never call place_order in the same turn as preview_order. Show the preview and wait for explicit confirmation in the next turn."
              );
              const text = rejection.content[0].text;
              send({
                type: "tool_trace",
                name,
                argsSummary: summarizeArgs(name, rawArgs),
                result: JSON.parse(text),
                errorCode: "PREVIEW_GATE_VIOLATION",
                isError: true,
                durationMs: 0,
              });
              toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
              continue;
            }

            if (name === "place_order" && !EXPLICIT_CONFIRM.test(latestUserText)) {
              const rejection = guardrailRejection(
                "CONFIRMATION_REQUIRED",
                "Explicit user confirmation is required before placing an order. Show the itemized preview and wait for 'yes' or 'confirm'."
              );
              const text = rejection.content[0].text;
              send({
                type: "tool_trace",
                name,
                argsSummary: summarizeArgs(name, rawArgs),
                result: JSON.parse(text),
                errorCode: "CONFIRMATION_REQUIRED",
                isError: true,
                durationMs: 0,
              });
              toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
              continue;
            }

            // Deterministic >₹2,000 second-confirmation gate.
            if (name === "place_order") {
              const wantsHighValue = rawArgs.confirm_high_value === true;
              if ((wantsHighValue || highValuePreviewTotal !== null || (prevHighValuePrompt.total ?? 0) > 2000) && !highValueSecondConfirmGranted) {
                const totalMsg = highValuePreviewTotal ?? prevHighValuePrompt.total;
                const msg = totalMsg
                  ? `Orders above ₹2,000 require a second explicit confirmation. The preview total is ₹${Number(totalMsg).toLocaleString("en-IN")}. Please reply with an explicit confirmation (e.g. "yes, confirm this order above ₹2,000") before placing it.`
                  : "Orders above ₹2,000 require a second explicit confirmation. Please explicitly confirm the high-value total before placing the order.";
                const rejection = guardrailRejection("HIGH_VALUE_CONFIRMATION_REQUIRED", msg);
                const text = rejection.content[0].text;
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: JSON.parse(text),
                  errorCode: "HIGH_VALUE_CONFIRMATION_REQUIRED",
                  isError: true,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                continue;
              }
              if (highValueSecondConfirmGranted && (highValuePreviewTotal ?? prevHighValuePrompt.total ?? 0) > 2000) {
                rawArgs.confirm_high_value = true;
              }
            }

            // Explicit secondary confirmation for >₹2,000 orders.
            if (
              name === "place_order" &&
              rawArgs.confirm_high_value === true &&
              !highValueSecondConfirmGranted &&
              !HIGH_VALUE_EXPLICIT.test(latestUserText)
            ) {
              const rejection = guardrailRejection(
                "HIGH_VALUE_CONFIRMATION_REQUIRED",
                "Orders above ₹2,000 require an explicit second confirmation of the high-value total before confirm_high_value: true."
              );
              const text = rejection.content[0].text;
              send({
                type: "tool_trace",
                name,
                argsSummary: summarizeArgs(name, rawArgs),
                result: { error: "HIGH_VALUE_CONFIRMATION_REQUIRED" },
                errorCode: "HIGH_VALUE_CONFIRMATION_REQUIRED",
                isError: true,
                durationMs: 0,
              });
              toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
              continue;
            }

            // Reject fabricated/placeholder dishIds not grounded in this turn's tools,
            // server-built cart/history context, or explicit user text.
            if (name === "add_to_cart") {
              const requestedDishId =
                typeof rawArgs.dishId === "string" ? rawArgs.dishId.trim() : "";
              const escapedId = requestedDishId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const idBoundary = requestedDishId ? new RegExp(`\\b${escapedId}\\b`) : null;
              const inTrustedContext =
                idBoundary !== null &&
                (idBoundary.test(messages[0]?.content ?? "") || idBoundary.test(latestUserText));
              if (!requestedDishId || (!verifiedDishIds.has(requestedDishId) && !inTrustedContext)) {
                const rejection = guardrailRejection(
                  "UNVERIFIED_DISH_ID",
                  "Dish id was not verified in this turn. Previous turns' tool outputs are not kept in history. First call search_restaurants (if needed) and get_menu (keeping any stated max_price or filters from the conversation), then call add_to_cart with an exact id from safe_dishes."
                );
                const text = rejection.content[0].text;
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: JSON.parse(text),
                  errorCode: "UNVERIFIED_DISH_ID",
                  isError: true,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                continue;
              }
            }

            // Search loop guard: never repeat the same search key back-to-back
            // and cap total searches per turn. A different broadened search is
            // allowed up to the cap so a truncated/over-filtered first slice is
            // not a premature zero-result dead end.
            if (name === "search_restaurants") {
              const searchKey = searchCacheKey(rawArgs);
              const limitMessage =
                searchExecutedCount >= MAX_SEARCH_CALLS_PER_TURN
                  ? `At most ${MAX_SEARCH_CALLS_PER_TURN} search_restaurants calls are allowed per turn. Use the results already returned.`
                  : "That exact search_restaurants query was already executed in this turn. Do not repeat it — broaden the filters once or use the results you already have.";
              if (
                searchExecutedCount >= MAX_SEARCH_CALLS_PER_TURN ||
                (searchExecutedCount > 0 && lastSearchKey === searchKey)
              ) {
                const rejection = guardrailRejection("SEARCH_LIMIT_REACHED", limitMessage);
                const text = rejection.content[0].text;
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: JSON.parse(text),
                  errorCode: "SEARCH_LIMIT_REACHED",
                  isError: true,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
                continue;
              }
            }

            // Per-turn memoization for duplicate get_menu calls.
            if (name === "get_menu") {
              const cached = menuCache.get(menuCacheKey(rawArgs));
              if (cached !== undefined) {
                send({
                  type: "tool_trace",
                  name,
                  argsSummary: summarizeArgs(name, rawArgs),
                  result: { ok: true, cached: true },
                  errorCode: null,
                  isError: false,
                  durationMs: 0,
                });
                toolMessages.push({ role: "tool", toolCallId: call.id, name, content: cached });
                continue;
              }
            }

            const { trace, resultText, rawResult } = await executeBoundTool(user, name, rawArgs, {
              latestUserText,
              ...(followupPlan?.matchedDishes.length
                ? { explicitNames: followupPlan.matchedDishes.map((d) => d.name) }
                : followupPlan?.matchedDishName
                ? { explicitNames: [followupPlan.matchedDishName] }
                : {}),
            });
            let menuContextForTurn: ReturnType<typeof extractMenuContext> = null;
            if (!trace.isError) {
              if (name === "get_menu") {
                menuCache.set(menuCacheKey(rawArgs), resultText);
                menuContextForTurn = extractMenuContext(
                  rawArgs.restaurantId,
                  rawResult ?? resultText
                );
                if (menuContextForTurn) {
                  activeMenuCtxForTurn = menuContextForTurn;
                  rememberMenuContext(user.id, menuContextForTurn);
                }
                const menuRid = String(
                  menuContextForTurn?.restaurantId ?? rawArgs.restaurantId ?? ""
                ).trim();
                const rawDishesForMenu = rawMenuDishes(rawResult ?? resultText);
                if (menuRid && rawDishesForMenu.length) {
                  rawMenuByRestaurant.set(menuRid, {
                    ...(menuContextForTurn?.restaurantName
                      ? { restaurantName: menuContextForTurn.restaurantName }
                      : {}),
                    rawDishes: rawDishesForMenu,
                  });
                }
                try {
                  const parsed = JSON.parse(resultText);
                  const list = Array.isArray(parsed?.safe_dishes)
                    ? parsed.safe_dishes
                    : Array.isArray(parsed?.dishes)
                    ? parsed.dishes.filter((d: { isSafeForUser?: boolean }) => Boolean(d?.isSafeForUser))
                    : [];
                  for (const d of list) {
                    if (d?.id != null) verifiedDishIds.add(String(d.id));
                  }
                  if (Array.isArray(parsed?.unsafe_named_dishes)) {
                    for (const d of parsed.unsafe_named_dishes) {
                      if (d?.id != null) verifiedDishIds.add(String(d.id));
                    }
                  }
                } catch {
                  // Ignore non-JSON tool results.
                }
              }
              if (name === "view_cart") {
                try {
                  const parsed = JSON.parse(resultText);
                  if (Array.isArray(parsed?.items)) {
                    for (const item of parsed.items) {
                      if (item?.dishId != null) verifiedDishIds.add(String(item.dishId));
                    }
                  }
                } catch {
                  // Ignore non-JSON tool results.
                }
              }
              if (name === "search_restaurants") {
                searchExecutedCount++;
                lastSearchKey = searchCacheKey(rawArgs);
              }
              if (name === "preview_order") {
                const rawRes = (trace.result ?? null) as Record<string, unknown> | null;
                const total = Number(rawRes?.totalAmount ?? 0);
                if (rawRes?.requiresHighValueConfirm === true || total > 2000) {
                  highValuePreviewTotal = Number.isFinite(total) && total > 0 ? total : highValuePreviewTotal;
                }
              }
              if (name === "add_to_cart" || name === "preview_order" || name === "place_order") {
                successes.push({ name, args: rawArgs });
              }
              if (
                name === "add_to_cart" ||
                name === "preview_order" ||
                name === "place_order" ||
                name === "cancel_order"
              ) {
                contextDirty = true;
              }
              if (name === "add_to_cart" || name === "place_order" || name === "cancel_order") {
                stateChangedInTurn = true;
              }
              if (name === "place_order" && rawResult && typeof rawResult === "object") {
                const committed = (rawResult as Record<string, any>).order;
                if (committed && typeof committed.id === "string" && committed.id) {
                  committedPlacedOrder = committed;
                }
              }
            }
            let pairingExtras: { pairings?: DishRecommendation[] } = {};
            if (name === "add_to_cart" && !trace.isError) {
              const addedDishId =
                typeof rawArgs.dishId === "string" ? rawArgs.dishId.trim() : "";
              let foundAdded:
                | {
                    id: string;
                    name: string;
                    restaurantId: string;
                    restaurantName?: string;
                    rawDishes: Record<string, any>[];
                    ctxDishes: PriorMenuDish[];
                  }
                | null = null;
              if (addedDishId) {
                for (const [rid, menu] of rawMenuByRestaurant) {
                  const hit = menu.rawDishes.find(
                    (dish) => String(dish?.id ?? "") === addedDishId
                  );
                  if (!hit) continue;
                  foundAdded = {
                    id: addedDishId,
                    name: String(hit.name ?? ""),
                    restaurantId: rid,
                    ...(menu.restaurantName
                      ? { restaurantName: menu.restaurantName }
                      : {}),
                    rawDishes: menu.rawDishes,
                    ctxDishes:
                      activeMenuCtxForTurn?.restaurantId === rid
                        ? activeMenuCtxForTurn.dishes
                        : [],
                  };
                  break;
                }
                if (!foundAdded && activeMenuCtxForTurn) {
                  const hitCtx = activeMenuCtxForTurn.dishes.find(
                    (dish) => dish.id === addedDishId
                  );
                  if (hitCtx) {
                    const rid = activeMenuCtxForTurn.restaurantId;
                    foundAdded = {
                      id: hitCtx.id,
                      name: hitCtx.name,
                      restaurantId: rid,
                      ...(activeMenuCtxForTurn.restaurantName
                        ? { restaurantName: activeMenuCtxForTurn.restaurantName }
                        : {}),
                      rawDishes: rawMenuByRestaurant.get(rid)?.rawDishes ?? [],
                      ctxDishes: activeMenuCtxForTurn.dishes,
                    };
                  }
                }
              }
              if (foundAdded) {
                const pairings = pairingsFor(
                  { id: foundAdded.id, name: foundAdded.name },
                  {
                    restaurantId: foundAdded.restaurantId,
                    restaurantName: foundAdded.restaurantName,
                    rawDishes: foundAdded.rawDishes,
                    ctxDishes: foundAdded.ctxDishes,
                  },
                  2
                );
                if (pairings.length) pairingExtras = { pairings };
              }
            }
            send({
              ...trace,
              ...(menuContextForTurn
                ? traceExtrasFor(menuContextForTurn, rawResult, undefined, {
                    category: detectRequestedCategory(latestUserText),
                  })
                : {}),
              ...pairingExtras,
            });
            toolMessages.push({ role: "tool", toolCallId: call.id, name, content: resultText });
            if (!trace.isError) {
              const compact = (() => {
                try {
                  const obj = JSON.parse(resultText);
                  if (obj?.error) return null;
                  if (Array.isArray(obj?.safe_dishes)) {
                    return `${name}: ${obj.safe_dishes.length} safe dishes at ${obj.restaurant?.id ?? "menu"}`;
                  }
                  if (Array.isArray(obj?.restaurants)) {
                    const altFacts = Array.isArray(obj?.safe_alternatives)
                      ? obj.safe_alternatives
                          .slice(0, 3)
                          .map(
                            (d: any) =>
                              `${d?.name ?? "dish"}@${d?.restaurantId ?? "?"} ₹${d?.price ?? "?"}`
                          )
                          .join(", ")
                      : "";
                    return `${name}: ${obj.restaurants.length} restaurants${
                      altFacts ? `; safe alternatives: ${altFacts}` : ""
                    }`;
                  }
                  if (obj?.totalAmount != null) {
                    return `${name}: total ₹${Number(obj.totalAmount).toLocaleString("en-IN")}`;
                  }
                  if (obj?.order) {
                    return `${name}: order ${obj.order.id} status=${obj.order.status ?? "PLACED"}`;
                  }
                } catch {
                  // Ignore non-JSON tool results.
                }
                return null;
              })();
              if (compact) verifiedToolSummaries.push(compact);
            }
          }

          messages.push({
            role: "assistant",
            content: null,
            toolCalls: emittedToolCalls.map((c) => ({
              id: c.id,
              name: c.name,
              arguments: { ...(c.arguments ?? {}) },
            })),
          });
          messages.push(...toolMessages);

          // A successful place_order is rendered strictly from the committed DB
          // order items/total — never from model paraphrase or preview state.
          if (committedPlacedOrder) {
            sendText(formatPlacedReply(committedPlacedOrder));
            emittedVisibleText = true;
            break;
          }
        }

        // Bounded final text-only synthesis when the tool-round cap was consumed
        // without emitting any visible answer (never exit silently). Tools are
        // omitted so this call cannot issue new mutations or duplicate text.
        if (!emittedVisibleText) {
          const synthesisMessages: ProviderMessage[] = [
            { role: "system", content: await buildTurnSystemPrompt() },
            ...trimHistoryForLlm(history, { followUp: Boolean(followupPlan) }).map(
              (m) => ({ role: m.role, content: m.content } as ProviderMessage)
            ),
            {
              role: "user",
              content:
                "[SERVER_GUARDRAIL] The tool-round budget is exhausted. Write ONE concise, grounded final reply now using ONLY verified results from the tool calls already executed in this turn. " +
                (verifiedToolSummaries.length
                  ? `Verified tool facts: ${verifiedToolSummaries.slice(-6).join("; ")}. `
                  : "") +
                "Never invent dish names, prices, ETAs, or claim a cart/order mutation that did not succeed. If no safe option fits the user's stated constraints, say so plainly and suggest a realistic budget/cuisine/ETA adjustment without relaxing diet or allergens.",
            },
          ];
          let synthesisText = "";
          try {
            for await (const event of streamWithFallback(compactOlderToolResults(synthesisMessages), {
              textOnly: true,
            })) {
              if (event.type === "text") synthesisText += event.text;
            }
          } catch (err) {
            console.warn("[agent-provider] final synthesis turn failed:", err instanceof Error ? err.message : "unknown");
          }
          if (synthesisText.trim() && !hasPhantomClaim(synthesisText, successes)) {
            recordShownInReply(synthesisText);
            sendText(synthesisText);
            emittedVisibleText = true;
          }
          if (!emittedVisibleText) {
            const liveState = await buildAgentContext(user);
            sendText(`I checked the live menu but couldn't confirm a compliant option within your stated limits. Here is the current server state:

${liveState}
Please adjust your budget, spice, or ETA — I will never relax diet or allergen safety.`);
          }
        }

        sendDone();
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : "Unexpected agent error.";
        console.warn("[agent-provider] chat turn failed:", rawMessage.slice(0, 300));
        if (!clientAbort.signal.aborted && !closeCalled && !enqueueFailed) {
          if (!sentAnyText) {
            sendText(
              stateChangedInTurn
                ? "I completed part of that request, but I’m having trouble finishing the reply right now. Please check your live cart or orders above — nothing else will change without your confirmation."
                : HUMAN_FALLBACK_REPLY
            );
          }
          send({
            type: "error",
            code: "AGENT_ERROR",
            message: stateChangedInTurn
              ? "Couldn't finish that reply right now. Check your cart or orders for the latest state."
              : "Couldn't finish that reply right now. Nothing changed in your cart or order.",
          });
        }
        sendDone();
      } finally {
        clearHeartbeat();
        sendDone();
        safeClose();
      }
    },
    cancel() {
      closeCalled = true;
      clearHeartbeat();
      clientAbort.abort();
      req.signal.removeEventListener("abort", onReqAbort);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
