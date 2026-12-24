import { getAuthUser } from "@/lib/auth";
import { buildAgentSystemPrompt } from "@/lib/agent/systemPrompt";
import { buildAgentContext } from "@/lib/agent/context";
import {
  getProviderChain,
  isFallbackError,
  type ProviderEvent,
  type ProviderMessage,
} from "@/lib/agent/providers";
import { compactOlderToolResults } from "@/lib/agent/compact";
import { executeBoundTool, TOOL_NAMES, summarizeArgs, type ToolName } from "@/lib/agent/tools";
import { guardrailRejection, stripDietaryWords } from "@/lib/commerce/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type IncomingMessage = { role: "user" | "assistant"; content: string };

const EXPLICIT_CONFIRM = /\b(yes|confirm|confirmed|place it|place the order|go ahead|proceed|place order)\b/i;
const BARE_CONFIRM = /^(yes|yep|yeah|sure|works|that works|ok|okay|fine|confirmed|confirm|go ahead|proceed|place it|place the order|sounds good)[.! ]*$/i;
const HIGH_VALUE_EXPLICIT =
  /\b(second|explicit)\s+confirmation\b|\bconfirm(?:ed|ing)?\b.*\b(high[\s-]?value|₹?2,?000|above|total|order)\b|\b(high[\s-]?value|₹?2,?000)\b.*\bconfirm/i;

const CART_CLAIM_RE =
  /\b(added|put|placed)\b[^.!?\n]*\b(to|in)\b[^.!?\n]*\byour cart\b|\byour cart\b[^.!?\n]*\b(now (has|contains|includes))\b/i;
const ORDER_PLACED_CLAIM_RE =
  /\b(order (has been|is|was)?\s*placed|placed your order|order confirmed|successfully (ordered|placed)|your order is (on its way|confirmed|placed)|order id\b)/i;

const MAX_TOOL_ROUNDS = 6;
const MAX_SEARCH_CALLS_PER_TURN = 2;
const GREETING_REPLY = "Hey! What are you craving today?";
const GREETING_REPEAT_REPLY = "Hi again! What would you like to eat today?";
const EMPTY_CART_FOLLOWUP_REPLY =
  "I don't have an order pending yet — tell me what you'd like to eat (cuisine, dish, or budget) and I'll find safe options.";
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
  const user = await getAuthUser(req);
  if (!user) {
    return new Response(JSON.stringify({ error: "unauthorized", message: "Authentication required." }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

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

  let body: { messages?: IncomingMessage[] };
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
  for (let i = history.length - 2; i >= 0; i--) {
    if (history[i].role === "assistant") {
      prevAssistantMsg = history[i].content;
      break;
    }
  }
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
          send({
            type: "text",
            text: greetingFastPath
              ? repeatedGreetingFastPath
                ? GREETING_REPEAT_REPLY
                : GREETING_REPLY
              : EMPTY_CART_FOLLOWUP_REPLY,
          });
          sendDone();
          return;
        }

        const messages: ProviderMessage[] = [
          { role: "system", content: await buildAgentSystemPrompt(user) },
          ...history.map((m) => ({ role: m.role, content: m.content } as ProviderMessage)),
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
        const searchCache = new Map<string, string>();
        const verifiedDishIds = new Set<string>();
        let searchExecutedCount = 0;
        let firstSearchReturnedZero = false;
        let contextDirty = false;

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          // Refresh trusted cart/history context only after a state-changing tool
          // (initial context is already fresh from before the loop).
          if (round > 0 && contextDirty) {
            messages[0] = { role: "system", content: await buildAgentSystemPrompt(user) };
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
              send({
                type: "text",
                text: `I couldn't verify that cart or order change — no matching tool call succeeded. Here is the live server state:\n\n${liveState}`,
              });
              break;
            }
            if (roundText.trim()) {
              emittedVisibleText = true;
              send({ type: "text", text: roundText.trim() });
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

            // Per-turn memoization for duplicate get_menu / search_restaurants calls.
            if (name === "get_menu" || name === "search_restaurants") {
              const key = name === "get_menu" ? menuCacheKey(rawArgs) : searchCacheKey(rawArgs);
              const cache = name === "get_menu" ? menuCache : searchCache;
              const cached = cache.get(key);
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

            // Cap redundant distinct searches (first returning 0 may retry with broader filters).
            if (
              name === "search_restaurants" &&
              searchExecutedCount >= MAX_SEARCH_CALLS_PER_TURN &&
              !firstSearchReturnedZero
            ) {
              const rejection = guardrailRejection(
                "SEARCH_LIMIT_REACHED",
                `At most ${MAX_SEARCH_CALLS_PER_TURN} distinct search_restaurants calls are allowed per turn. Use the restaurants already returned (call get_menu on the best match) or answer with the verified results you have.`
              );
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

            const { trace, resultText } = await executeBoundTool(user, name, rawArgs, {
              latestUserText,
            });
            if (!trace.isError) {
              if (name === "get_menu") {
                menuCache.set(menuCacheKey(rawArgs), resultText);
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
                searchCache.set(searchCacheKey(rawArgs), resultText);
                searchExecutedCount++;
                if (searchExecutedCount === 1) {
                  try {
                    const parsed = JSON.parse(resultText);
                    const count = Array.isArray(parsed?.restaurants) ? parsed.restaurants.length : -1;
                    if (count === 0) firstSearchReturnedZero = true;
                  } catch {
                    // Ignore non-JSON tool results.
                  }
                }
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
            }
            send(trace);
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
                    return `${name}: ${obj.restaurants.length} restaurants`;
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
        }

        // Bounded final text-only synthesis when the tool-round cap was consumed
        // without emitting any visible answer (never exit silently). Tools are
        // omitted so this call cannot issue new mutations or duplicate text.
        if (!emittedVisibleText) {
          const synthesisMessages: ProviderMessage[] = [
            { role: "system", content: await buildAgentSystemPrompt(user) },
            ...history.map((m) => ({ role: m.role, content: m.content } as ProviderMessage)),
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
            send({ type: "text", text: synthesisText });
            emittedVisibleText = true;
          }
          if (!emittedVisibleText) {
            const liveState = await buildAgentContext(user);
            send({
              type: "text",
              text: `I checked the live menu but couldn't confirm a compliant option within your stated limits. Here is the current server state:

${liveState}
Please adjust your budget, spice, or ETA — I will never relax diet or allergen safety.`,
            });
          }
        }

        sendDone();
      } catch (err) {
        if (!clientAbort.signal.aborted && !closeCalled && !enqueueFailed) {
          const message = err instanceof Error ? err.message : "Unexpected agent error.";
          send({ type: "error", code: "AGENT_ERROR", message });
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
