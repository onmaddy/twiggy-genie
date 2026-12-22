import { getAuthUser } from "@/lib/auth";
import { buildAgentSystemPrompt } from "@/lib/agent/systemPrompt";
import {
  getProviderChain,
  isFallbackError,
  type ProviderEvent,
  type ProviderMessage,
} from "@/lib/agent/providers";
import { compactOlderToolResults } from "@/lib/agent/compact";
import { executeBoundTool, TOOL_NAMES, summarizeArgs, type ToolName } from "@/lib/agent/tools";
import { guardrailRejection } from "@/lib/commerce/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type IncomingMessage = { role: "user" | "assistant"; content: string };

const EXPLICIT_CONFIRM = /\b(yes|confirm|confirmed|place it|place the order|go ahead|proceed|place order)\b/i;
const MAX_TOOL_ROUNDS = 5;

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
      const streamWithFallback = async function* (messages: ProviderMessage[]): AsyncGenerator<ProviderEvent> {
        while (chainIndex < chain.length) {
          const current = chain[chainIndex];
          try {
            for await (const event of current.stream(messages)) yield event;
            return;
          } catch (err) {
            const next = chain[chainIndex + 1];
            if (!isFallbackError(err) || !next) throw err;
            console.warn(
              `[agent-provider] ${current.label} ${err.reason} (HTTP ${err.status}); falling back to ${next.label}`
            );
            chainIndex++;
            send({
              type: "meta",
              provider: next.label,
              fallbackFrom: current.label,
              reason: err.reason,
              status: err.status,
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
        const menuCache = new Map<string, string>();

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          // Fresh cart + order history on every provider turn.
          messages[0] = { role: "system", content: await buildAgentSystemPrompt(user) };

          let emittedToolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
          for await (const event of streamWithFallback(compactOlderToolResults(messages))) {
            if (event.type === "text") {
              send({ type: "text", text: event.text });
            } else if (event.type === "tool_calls") {
              emittedToolCalls = event.calls;
            }
          }

          if (!emittedToolCalls.length) break;

          const toolMessages: ProviderMessage[] = [];
          for (const call of emittedToolCalls) {
            const rawArgs = { ...(call.arguments ?? {}) };
            delete rawArgs.user_id; // Never accept user_id from the LLM.
            const name = call.name as ToolName;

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
                result: { error: "PREVIEW_GATE_VIOLATION" },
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
                result: { error: "CONFIRMATION_REQUIRED" },
                errorCode: "CONFIRMATION_REQUIRED",
                isError: true,
                durationMs: 0,
              });
              toolMessages.push({ role: "tool", toolCallId: call.id, name, content: text });
              continue;
            }

            if (name === "get_menu") {
              const cacheKey = menuCacheKey(rawArgs);
              const cached = menuCache.get(cacheKey);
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
            if (name === "get_menu" && !trace.isError) {
              menuCache.set(menuCacheKey(rawArgs), resultText);
            }
            send(trace);
            toolMessages.push({ role: "tool", toolCallId: call.id, name, content: resultText });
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
