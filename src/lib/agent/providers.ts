import { geminiToolDefinitions, groqToolDefinitions } from "./tools";

export type AgentToolCall = { id: string; name: string; arguments: Record<string, unknown> };
export type ProviderLabel = "nvidia" | "gemini" | "groq";

export type ProviderMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: AgentToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool_calls"; calls: AgentToolCall[] };

export interface StreamOptions {
  /** Omit tool definitions so the provider can only emit a final text answer. */
  textOnly?: boolean;
}

export interface ChatProvider {
  readonly label: ProviderLabel;
  stream(messages: ProviderMessage[], options?: StreamOptions): AsyncGenerator<ProviderEvent>;
}

/** Safe tool-chaining for OpenAI-compatible chat completions. */
function openAiToolParams(options?: StreamOptions): Record<string, unknown> {
  return options?.textOnly
    ? {}
    : { tools: groqToolDefinitions(), tool_choice: "auto" };
}

/** Typed provider HTTP failure; retryable errors trigger the next provider in the chain. */
export class ProviderHttpError extends Error {
  constructor(
    readonly provider: ProviderLabel,
    readonly status: number,
    readonly retryable: boolean,
    readonly reason: string,
    readonly detail: string
  ) {
    super(`${provider} HTTP ${status} (${reason}): ${detail}`);
    this.name = "ProviderHttpError";
  }
}

export type ProviderFallbackReason = "rate_limit" | "model_not_found" | "server_error";

export function isFallbackError(err: unknown): err is ProviderHttpError {
  return err instanceof ProviderHttpError && err.retryable;
}

export function isRateLimitError(err: unknown): boolean {
  return (
    (err instanceof ProviderHttpError && err.reason === "rate_limit") ||
    (err as { status?: number })?.status === 429
  );
}

const MAX_BACKOFF_MS = 10_000;
const MAX_TOTAL_429_WAIT_MS = 12_000; // Bounded so fallback happens promptly
const MAX_429_RETRIES = 1;
const MAX_5XX_RETRIES = 1;
const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Parse Retry-After header or Groq/NVIDIA "Please try again in Xs" body message. */
export function parseRetryAfterMs(res: Response, body: string): number {
  const header = res.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_BACKOFF_MS, Math.ceil(seconds * 1000));
    }
    const date = Date.parse(header);
    if (Number.isFinite(date)) {
      return Math.min(MAX_BACKOFF_MS, Math.max(0, date - Date.now()));
    }
  }
  const match =
    body.match(/try again in\s+(\d+(?:\.\d+)?)\s*s/i) ||
    body.match(/retry[- ]?after\s*:?\s*(\d+(?:\.\d+)?)\s*(?:s|seconds)?/i);
  if (match) return Math.min(MAX_BACKOFF_MS, Math.ceil(Number(match[1]) * 1000));
  return 2_000;
}

/** Fetch with bounded 429 retry; classifies 429 / 404 model_not_found / 5xx for chain fallback. */
async function fetchWithProviderRetry(
  url: string,
  buildInit: () => RequestInit,
  label: ProviderLabel
): Promise<Response> {
  let waitedMs = 0;
  let retries429 = 0;
  let retries5xx = 0;
  while (true) {
    const res = await fetch(url, buildInit());
    if (res.ok) return res;

    const detail = (await res.text()).slice(0, 800);
    if (res.status === 429) {
      const delay = parseRetryAfterMs(res, detail);
      if (retries429 >= MAX_429_RETRIES || waitedMs + delay > MAX_TOTAL_429_WAIT_MS) {
        throw new ProviderHttpError(label, 429, true, "rate_limit", detail);
      }
      retries429++;
      console.warn(`[agent-provider] ${label} HTTP 429; retrying in ${(delay / 1000).toFixed(1)}s`);
      await sleep(delay);
      waitedMs += delay;
      continue;
    }
    if (res.status === 404 && /model[_ -]?not[_ -]?found|unknown model|does not exist/i.test(detail)) {
      throw new ProviderHttpError(label, 404, true, "model_not_found", detail);
    }
    if (res.status >= 500) {
      if ((res.status === 502 || res.status === 503 || res.status === 504) && retries5xx < MAX_5XX_RETRIES) {
        const delay = 1500 + Math.floor(Math.random() * 500);
        retries5xx++;
        console.warn(`[agent-provider] ${label} HTTP ${res.status}; transient retry in ${(delay / 1000).toFixed(2)}s`);
        await sleep(delay);
        waitedMs += delay;
        continue;
      }
      throw new ProviderHttpError(label, res.status, true, "server_error", detail);
    }
    throw new ProviderHttpError(label, res.status, false, "http_error", detail);
  }
}

async function* parseSse(res: Response): AsyncGenerator<Record<string, unknown>> {
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 600);
    throw new Error(`LLM provider HTTP ${res.status}: ${detail}`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("LLM provider returned no stream body.");
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLines = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      if (!dataLines.length) continue;
      const payload = dataLines.join("\n");
      if (payload === "[DONE]") return;
      try {
        yield JSON.parse(payload) as Record<string, unknown>;
      } catch {
        // Ignore non-JSON keepalive lines.
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* OpenAI-compatible streaming (NVIDIA NIM + Groq)                      */
/* ------------------------------------------------------------------ */

function openAiMessages(messages: ProviderMessage[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === "assistant") {
      return {
        role: "assistant",
        content: m.content,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              })),
            }
          : {}),
      };
    }
    return { role: m.role, content: m.content };
  });
}

/**
 * Parse OpenAI-compatible SSE chunks. Only delta.content is emitted as visible
 * text: delta.reasoning_content / delta.reasoning and <think> blocks never leak
 * into the chat bubble.
 */
async function* parseOpenAiStream(res: Response, options?: StreamOptions): AsyncGenerator<ProviderEvent> {
  const partial = new Map<number, { id: string; name: string; args: string }>();
  let inThinkTag = false;
  let thinkCarry = "";
  let emittedAny = false;
  let finishReason: string | null = null;

  const visibleText = (raw: string): string => {
    let text = thinkCarry + raw;
    thinkCarry = "";
    let out = "";
    while (text.length) {
      if (inThinkTag) {
        const end = text.indexOf("</think>");
        if (end === -1) {
          // Keep only a short suffix in case the closing tag is split across chunks.
          thinkCarry = text.length <= 8 ? text : "";
          return out;
        }
        text = text.slice(end + 8);
        inThinkTag = false;
      } else {
        const start = text.indexOf("<think>");
        const close = text.indexOf("</think>");
        if (start !== -1 && (close === -1 || start < close)) {
          out += text.slice(0, start);
          text = text.slice(start + 7);
          inThinkTag = true;
        } else if (close !== -1) {
          text = text.slice(0, close) + text.slice(close + 8);
        } else if (text.length <= 8 && /<\/?thi(nk?)?$/.test(text)) {
          thinkCarry = text;
          return out;
        } else {
          out += text;
          return out;
        }
      }
    }
    return out;
  };

  for await (const chunk of parseSse(res)) {
    const choices = chunk.choices as
      | Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string; tool_calls?: Array<any> }; finish_reason?: string | null }>
      | undefined;
    const choice = choices?.[0];
    const delta = choice?.delta;
    if (choice?.finish_reason) finishReason = String(choice.finish_reason);
    if (!delta) continue;
    // Explicitly ignore delta.reasoning_content and delta.reasoning.
    if (typeof delta.content === "string" && delta.content) {
      const text = visibleText(delta.content);
      if (text) { emittedAny = true; yield { type: "text", text }; }
    }
    for (const tc of options?.textOnly ? [] : delta.tool_calls ?? []) {
      const idx = Number(tc.index ?? 0);
      const cur = partial.get(idx) ?? { id: "", name: "", args: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      partial.set(idx, cur);
    }
  }

  const calls: AgentToolCall[] = [];
  for (const idx of Array.from(partial.keys()).sort((a, b) => a - b)) {
    const cur = partial.get(idx)!;
    if (!cur.name) continue;
    let args: Record<string, unknown> = {};
    try {
      args = cur.args ? JSON.parse(cur.args) : {};
    } catch {
      args = {};
    }
    calls.push({ id: cur.id || `call_${idx}`, name: cur.name, arguments: args });
  }
  if (calls.length) { emittedAny = true; yield { type: "tool_calls", calls }; }

  // Empty completion (common when reasoning/model hits token limit or transient provider glitch).
  // Throw so the fallback chain can try the next provider instead of producing a silent empty turn.
  if (!emittedAny) {
    console.warn(`[agent-provider] empty_model_completion${finishReason ? `:${finishReason}` : ""}`);
    throw new Error(`empty_model_completion${finishReason ? `:${finishReason}` : ""}`);
  }
}

/* ------------------------------------------------------------------ */
/* NVIDIA NIM                                                          */
/* ------------------------------------------------------------------ */

/** Thinking-control parameter depends on the Nemotron model family.
 *  Default: thinking OFF for agent tool loops to avoid reasoning tokens starving
 *  content (finish_reason=length / empty completions). Set NVIDIA_ENABLE_THINKING=true
 *  to explicitly opt in. */
export function nvidiaReasoningParams(model: string): Record<string, unknown> {
  if (process.env.NVIDIA_ENABLE_THINKING?.trim().toLowerCase() === "true") return {};
  if (/lightning/i.test(model)) {
    return { chat_template_kwargs: { enable_thinking: false } };
  }
  // super-vl and custom Nemotron models: disable thinking by default; dropped on 400 rejection.
  return { chat_template_kwargs: { enable_thinking: false } };
}

class NvidiaProvider implements ChatProvider {
  readonly label = "nvidia" as const;
  constructor(private apiKey: string, private model: string) {}

  async *stream(messages: ProviderMessage[], options?: StreamOptions): AsyncGenerator<ProviderEvent> {
    const reasoning = nvidiaReasoningParams(this.model);
    const toolParams = openAiToolParams(options);
    const url = "https://integrate.api.nvidia.com/v1/chat/completions";
    let res: Response;

    try {
      res = await fetchWithProviderRetry(
        url,
        () => ({
          method: "POST",
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({
            model: this.model,
            messages: openAiMessages(messages),
            ...toolParams,
            stream: true,
            temperature: 0.2,
            max_tokens: 2400,
            ...reasoning,
          }),
        }),
        this.label
      );
    } catch (err) {
      // Custom models may reject reasoning_effort / chat_template_kwargs with 400.
      if (
        err instanceof ProviderHttpError &&
        err.status === 400 &&
        Object.keys(reasoning).length > 0 &&
        /reasoning_effort|chat_template_kwargs|enable_thinking|unrecognized|unexpected|extra_forbidden|not supported/i.test(
          err.detail
        )
      ) {
        console.warn(`[agent-provider] nvidia rejected thinking parameter; retrying without it`);
        res = await fetchWithProviderRetry(
          url,
          () => ({
            method: "POST",
            headers: {
              authorization: `Bearer ${this.apiKey}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify({
              model: this.model,
              messages: openAiMessages(messages),
              ...toolParams,
              stream: true,
              temperature: 0.2,
              max_tokens: 2400,
            }),
          }),
          this.label
        );
      } else {
        throw err;
      }
    }

    yield* parseOpenAiStream(res, options);
  }
}

/* ------------------------------------------------------------------ */
/* Groq (OpenAI-compatible)                                            */
/* ------------------------------------------------------------------ */

class GroqProvider implements ChatProvider {
  readonly label = "groq" as const;
  constructor(private apiKey: string, private model: string) {}

  async *stream(messages: ProviderMessage[], options?: StreamOptions): AsyncGenerator<ProviderEvent> {
    const url = "https://api.groq.com/openai/v1/chat/completions";
    const toolParams = openAiToolParams(options);
    const headers = {
      authorization: `Bearer ${this.apiKey}`,
      "content-type": "application/json",
    };
    // gpt-oss reasoning tokens count against max_completion_tokens and default to medium.
    // Use low+hidden to leave budget for tool calls/content; drop reasoning_format only if
    // the endpoint rejects it (400). Never use "raw" with tool calling.
    const makeBody = (maxTokens: number, includeReasoningFormat = true) =>
      JSON.stringify({
        model: this.model,
        messages: openAiMessages(messages),
        ...toolParams,
        stream: true,
        temperature: 0.2,
        max_completion_tokens: maxTokens,
        reasoning_effort: "low",
        ...(includeReasoningFormat ? { reasoning_format: "hidden" } : {}),
      });

    const streamOnce = async (maxTokens: number, includeReasoningFormat = true) => {
      try {
        return await fetchWithProviderRetry(
          url,
          () => ({ method: "POST", headers, body: makeBody(maxTokens, includeReasoningFormat) }),
          this.label
        );
      } catch (err) {
        if (
          includeReasoningFormat &&
          err instanceof ProviderHttpError &&
          err.status === 400 &&
          /reasoning_format|unrecognized|unexpected|extra_forbidden|not supported|unknown/i.test(err.detail)
        ) {
          console.warn(`[agent-provider] ${this.label} rejected reasoning_format; retrying without it`);
          return await fetchWithProviderRetry(
            url,
            () => ({ method: "POST", headers, body: makeBody(maxTokens, false) }),
            this.label
          );
        }
        throw err;
      }
    };

    try {
      const res = await streamOnce(2400);
      yield* parseOpenAiStream(res, options);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/empty_model_completion(?::length)?/i.test(msg)) {
        console.warn(
          `[agent-provider] ${this.label} empty completion (${msg}); retrying once with max_completion_tokens=3200 without reasoning_format`
        );
        const retry = await streamOnce(3200, false);
        yield* parseOpenAiStream(retry, options);
        return;
      }
      throw err;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Gemini                                                              */
/* ------------------------------------------------------------------ */

function geminiContents(messages: ProviderMessage[]) {
  const system = messages
    .filter((m): m is Extract<ProviderMessage, { role: "system" }> => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: m.name, response: { result: m.content } } }],
      });
    } else if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: c.name, args: c.arguments } });
      }
      if (parts.length) contents.push({ role: "model", parts });
    } else {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    }
  }
  return { system, contents };
}

class GeminiProvider implements ChatProvider {
  readonly label = "gemini" as const;
  constructor(private apiKey: string, private model: string) {}

  async *stream(messages: ProviderMessage[], options?: StreamOptions): AsyncGenerator<ProviderEvent> {
    const { system, contents } = geminiContents(messages);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const res = await fetchWithProviderRetry(
      url,
      () => ({
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction: { parts: [{ text: system }] },
          ...(options?.textOnly ? {} : { tools: geminiToolDefinitions() }),
          generationConfig: { temperature: 0.2, maxOutputTokens: 1200 },
        }),
      }),
      this.label
    );

    const calls: AgentToolCall[] = [];
    for await (const chunk of parseSse(res)) {
      const candidates = chunk.candidates as Array<{ content?: { parts?: Array<Record<string, any>> } }> | undefined;
      for (const part of candidates?.[0]?.content?.parts ?? []) {
        if (typeof part.text === "string" && part.text) {
          yield { type: "text", text: part.text };
        }
        if (part.functionCall?.name) {
          calls.push({
            id: `call_${calls.length + 1}`,
            name: String(part.functionCall.name),
            arguments: (part.functionCall.args ?? {}) as Record<string, unknown>,
          });
        }
      }
    }
    if (calls.length) yield { type: "tool_calls", calls };
  }
}

/* ------------------------------------------------------------------ */
/* Provider chain                                                      */
/* ------------------------------------------------------------------ */

/** Ordered providers: LLM_PROVIDER honored first, else NVIDIA -> Gemini -> Groq. */
export function getProviderChain(): ChatProvider[] {
  const factories: Record<ProviderLabel, (() => ChatProvider) | null> = {
    nvidia: (() => {
      const key = process.env.NVIDIA_API_KEY?.trim();
      return key
        ? () => new NvidiaProvider(key, process.env.NVIDIA_MODEL?.trim() || DEFAULT_NVIDIA_MODEL)
        : null;
    })(),
    gemini: (() => {
      const key = process.env.GEMINI_API_KEY?.trim();
      return key
        ? () => new GeminiProvider(key, process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash")
        : null;
    })(),
    groq: (() => {
      const key = process.env.GROQ_API_KEY?.trim();
      return key
        ? () => new GroqProvider(key, process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-120b")
        : null;
    })(),
  };

  const preferred = process.env.LLM_PROVIDER?.trim().toLowerCase() as ProviderLabel | "";
  if (preferred) {
    if (!(preferred in factories) || !factories[preferred]) {
      throw new Error(`LLM_PROVIDER="${preferred}" is not configured (missing API key or unknown provider).`);
    }
    return [
      factories[preferred]!(),
      ...(["nvidia", "gemini", "groq"] as ProviderLabel[])
        .filter((l) => l !== preferred && factories[l])
        .map((l) => factories[l]!()),
    ];
  }

  return (["nvidia", "gemini", "groq"] as ProviderLabel[])
    .filter((l) => factories[l])
    .map((l) => factories[l]!());
}

export function getChatProvider(): ChatProvider {
  const chain = getProviderChain();
  if (!chain.length) {
    throw new Error("LLM provider not configured: set NVIDIA_API_KEY, GEMINI_API_KEY, or GROQ_API_KEY in .env.local.");
  }
  return chain[0];
}
