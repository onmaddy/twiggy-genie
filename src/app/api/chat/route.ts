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

type SuccessfulAction = { name: ToolName; args: Record<string, unknown> };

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

  let body: { messages?: IncomingMessage[] };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return new Response(JSON.stringify({ error: "invalid_json", message: "Request body must be valid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const history = Array.isArray(body.messages)
    ? body.messages
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .slice(-20)
    : [];
  if (!history.length || history[history.length - 1].role !== "user") {
    return new Response(JSON.stringify({ error: "invalid_messages", message: "A user message is required." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  const latestUserText = history[history.length - 1].content;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          // Client disconnected.
        }
      };

      // Walk the provider chain on 429, 404 model_not_found, or 5xx.
      let chainIndex = 0;
      const streamWithFallback = async function* (
        messages: ProviderMessage[],
        options?: { textOnly?: boolean }
      ): AsyncGenerator<ProviderEvent> {
        while (chainIndex < chain.length) {
          const current = chain[chainIndex];
          try {
            for await (const event of current.stream(messages, options)) yield event;
            return;
          } catch (err) {
            const next = chain[chainIndex + 1];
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
        send({ type: "meta", provider: chain[0].label });
        const messages: ProviderMessage[] = [
          { role: "system", content: await buildAgentSystemPrompt(user) },
          ...history.map((m) => ({ role: m.role, content: m.content } as ProviderMessage)),
        ];

        let previewCalledThisTurn = false;
        let correctionRetries = 0;
        let emittedVisibleText = false;
        const verifiedToolSummaries: string[] = [];
        const prevAssistantMsg =
          history.length >= 2 && history[history.length - 2].role === "assistant"
            ? history[history.length - 2].content
            : "";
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

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          // Fresh cart + order history on every provider turn.
          messages[0] = { role: "system", content: await buildAgentSystemPrompt(user) };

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
            if (roundText) {
              emittedVisibleText = true;
              send({ type: "text", text: roundText });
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
              const escapedId = requestedDishId.replace(/[.*+?^${}()|[\]\\]/g, "\\            // Per-turn memoization for duplicate get_menu / search_restaurants calls.");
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
              if (name === "search_restaurants") searchCache.set(searchCacheKey(rawArgs), resultText);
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

        send({ type: "done" });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unexpected agent error.";
        send({ type: "error", code: "AGENT_ERROR", message });
        send({ type: "done" });
      } finally {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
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
