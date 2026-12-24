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
import {
  contextHasDishName,
  extractMenuContext,
  findDishInMenu,
  priorMenuPromptBlock,
  rememberMenuContext,
  resolveFollowupPlan,
  type FollowupPlan,
  type PriorMenuContext,
} from "@/lib/agent/followup";
import { executeBoundTool, TOOL_NAMES, summarizeArgs, type ToolName } from "@/lib/agent/tools";
import { guardrailRejection, stripDietaryWords } from "@/lib/commerce/service";
import { sanitizeUntrustedText } from "@/lib/commerce/guardrails";
import type { DishRecommendation } from "@/lib/client-types";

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
  const followupPlan = fastPath
    ? null
    : resolveFollowupPlan(user.id, latestUserText, prevAssistantMsg, body.priorTurn);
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
      const recommendationsFor = (
        ctx: PriorMenuContext,
        rawResult: unknown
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
        return ctx.dishes
          .filter((d) => d.isSafeForUser)
          .slice(0, 4)
          .map((d) => {
            const raw = rawById.get(d.id) ?? {};
            const allergens = Array.isArray(raw.allergens)
              ? raw.allergens
                  .filter((a: unknown): a is string => typeof a === "string" && a.trim().length > 0)
                  .map((a: string) => sanitizeUntrustedText(a).trim().slice(0, 24))
                  .filter(Boolean)
                  .slice(0, 4)
              : [];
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
      const traceExtrasFor = (ctx: PriorMenuContext, rawResult?: unknown) => {
        const recommendations = recommendationsFor(ctx, rawResult);
        return {
          context: traceContextFor(ctx),
          ...(recommendations.length ? { recommendations } : {}),
        };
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
        const alts = ctx.dishes
          .filter((d) => d.isSafeForUser && d.id !== excludeId)
          .slice(0, 3);
        return alts
          .map((d) => `${d.name}${d.price != null ? ` (${inr(d.price)})` : ""}`)
          .join(", ");
      };

      /**
       * Deterministic follow-up handler: fresh get_menu on the active
       * restaurant, exact dish match, guarded add_to_cart / refusal reply.
       * Keeps dish follow-ups locked to the active menu with zero drift.
       */
      const runDeterministicFollowup = async (plan: FollowupPlan): Promise<string | null> => {
        const restaurantId = plan.context.restaurantId;
        const targetName = plan.matchedDishName;
        if (!targetName || (!plan.wantsAdd && !plan.isInquiry)) return null;
        const menuCall = await executeBoundTool(
          user,
          "get_menu",
          { restaurantId },
          { latestUserText, explicitNames: [targetName] }
        );
        if (menuCall.trace.isError) {
          send(menuCall.trace);
          const err = parseToolError(menuCall.resultText);
          return `I couldn't open that menu right now: ${err.message} (${err.code}). Nothing was changed in your cart.`;
        }
        const freshCtx = extractMenuContext(restaurantId, menuCall.rawResult ?? menuCall.resultText);
        if (freshCtx) rememberMenuContext(user.id, freshCtx);
        send(freshCtx ? { ...menuCall.trace, ...traceExtrasFor(freshCtx, menuCall.rawResult ?? menuCall.resultText) } : menuCall.trace);
        const ctxForCheck = freshCtx ?? plan.context;
        const freshDish =
          (plan.matchedDishId
            ? freshCtx?.dishes.find((d) => d.id === plan.matchedDishId)
            : undefined) ??
          (freshCtx ? findDishInMenu(freshCtx, targetName) : null);
        if (!freshDish) {
          if (contextHasDishName(ctxForCheck, targetName)) {
            return `I still have ${targetName} from the last menu, but I couldn't verify it on the live menu just now. Nothing was added to your cart — please try again in a moment.`;
          }
          return `I couldn't find ${targetName} on the live menu, so nothing was added to your cart.`;
        }
        if (!plan.wantsAdd && plan.isInquiry) {
          if (!freshDish.isSafeForUser) {
            const reason =
              freshDish.violations.join("; ") || "Not safe for your diet or allergen profile";
            const codes = new Set<string>();
            for (const violation of freshDish.violations.length
              ? freshDish.violations
              : [reason]) {
              const isAllergen = /contains?\b|allerg|peanut|tree.?nut|dairy|gluten|soy|shellfish|egg|sesame/i.test(
                violation
              );
              const isDiet = /vegetarian|jain|meat|diet/i.test(violation);
              if (isAllergen) codes.add("ALLERGEN_VIOLATION");
              if (isDiet) codes.add("DIET_VIOLATION");
            }
            const codePart = codes.size ? ` (${[...codes].join(", ")})` : "";
            const alts = freshCtx ? formatAlternatives(freshCtx, freshDish.id) : "";
            return `${freshDish.name} is not safe for your profile: ${reason}${codePart}. I haven't changed your cart.${
              alts ? `\n\nSafe options from ${freshCtx?.restaurantName ?? "this menu"}: ${alts}.` : ""
            }`;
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
          return `${freshDish.name} (${freshCtx?.restaurantName ?? "active menu"}): ${facts}.`;
        }
        const quantity = plan.quantity ?? 1;
        if (!freshDish.isSafeForUser) {
          // Call the real add_to_cart guardrail so the exact refusal code/message
          // is returned before any cart mutation occurs.
          const rejected = await executeBoundTool(user, "add_to_cart", {
            dishId: freshDish.id,
            quantity,
          });
          send(rejected.trace);
          const err = parseToolError(rejected.resultText);
          const alts = formatAlternatives(freshCtx ?? plan.context, freshDish.id);
          let text = `I can't add ${freshDish.name} to your cart: ${err.message} (${err.code}). Your cart is unchanged.`;
          if (alts) {
            text += `\n\nSafe options from ${freshCtx?.restaurantName ?? "this menu"}: ${alts}.`;
          } else {
            text += `\n\nNo safe dishes at ${freshCtx?.restaurantName ?? "this restaurant"} match your profile.`;
          }
          return text;
        }

        let addQty = quantity;
        if (plan.quantityMode === "set" && plan.quantity != null) {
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
            if (parsedCart?.totalAmount != null) cartTotal = Number(parsedCart.totalAmount);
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
        send(added.trace);
        if (added.trace.isError) {
          const err = parseToolError(added.resultText);
          return `I couldn't add ${freshDish.name} to your cart: ${err.message} (${err.code}). Your cart is unchanged.`;
        }
        let total = 0;
        let eta = 0;
        try {
          const parsedCart = JSON.parse(added.resultText);
          total = Number(parsedCart?.totalAmount ?? parsedCart?.grand_total ?? 0);
          eta = Number(parsedCart?.etaMinutes ?? 0);
        } catch {
          // Ignore malformed cart result.
        }
        const restaurantName = freshCtx?.restaurantName ?? "this restaurant";
        const totalPart =
          Number.isFinite(total) && total > 0
            ? ` Cart total ${inr(total)}${
                Number.isFinite(eta) && eta > 0 ? `, ETA ${Math.round(eta)} min` : ""
              }.`
            : "";
        if (plan.quantityMode === "set" && plan.quantity != null) {
          return `Done — ${freshDish.name} is now ×${plan.quantity} in your cart.${totalPart}`;
        }
        return `Added ${addQty > 1 ? `${addQty} × ` : ""}${freshDish.name} from ${restaurantName}.${totalPart}`;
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

        if (
          followupPlan &&
          followupPlan.matchedDishName &&
          (followupPlan.wantsAdd || followupPlan.isInquiry)
        ) {
          const reply = await runDeterministicFollowup(followupPlan);
          if (reply) {
            sendText(reply);
            sendDone();
            return;
          }
        }

        const messages: ProviderMessage[] = [
          { role: "system", content: await buildTurnSystemPrompt() },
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
        const verifiedDishIds = new Set<string>();
        let searchExecutedCount = 0;
        let lastSearchKey: string | null = null;
        let searchReturnedResults = false;
        let contextDirty = false;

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

            // Search loop guard: never repeat search_restaurants back-to-back
            // in the same turn once results have already been returned. A
            // zero-result first search may retry once with broader filters.
            if (name === "search_restaurants") {
              const searchKey = searchCacheKey(rawArgs);
              const limitMessage =
                searchExecutedCount >= MAX_SEARCH_CALLS_PER_TURN
                  ? `At most ${MAX_SEARCH_CALLS_PER_TURN} search_restaurants calls are allowed per turn. Use the results already returned.`
                  : searchReturnedResults
                  ? "search_restaurants already returned restaurants in this turn. Do not search again — use those results (call get_menu on the best open match) or answer with the verified results you have."
                  : "That exact search_restaurants query already returned zero results in this turn. Do not repeat it — broaden the filters once or answer with what you have.";
              if (
                searchExecutedCount >= MAX_SEARCH_CALLS_PER_TURN ||
                searchReturnedResults ||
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
              ...(followupPlan?.matchedDishName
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
                if (menuContextForTurn) rememberMenuContext(user.id, menuContextForTurn);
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
                try {
                  const parsed = JSON.parse(resultText);
                  const count = Array.isArray(parsed?.restaurants) ? parsed.restaurants.length : -1;
                  searchReturnedResults = count !== 0;
                } catch {
                  searchReturnedResults = true;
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
              if (name === "add_to_cart" || name === "place_order" || name === "cancel_order") {
                stateChangedInTurn = true;
              }
            }
            send(
              menuContextForTurn
                ? { ...trace, ...traceExtrasFor(menuContextForTurn, rawResult) }
                : trace
            );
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
            { role: "system", content: await buildTurnSystemPrompt() },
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
