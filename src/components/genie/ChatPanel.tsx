"use client";

import * as React from "react";
import { Send, Sparkles } from "lucide-react";
import { Button, Card, Input } from "@/components/ui/primitives";
import { ToolTracePill } from "./ToolTrace";
import type { ChatMessage, ChatToolTrace } from "@/lib/client-types";

export function ChatPanel({
  messages,
  setMessages,
  streaming,
  setStreaming,
  onToolComplete,
}: {
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  streaming: boolean;
  setStreaming: React.Dispatch<React.SetStateAction<boolean>>;
  onToolComplete: (trace: ChatToolTrace) => void;
}) {
  const [draft, setDraft] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const bottomRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, streaming]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || streaming) return;
    setError(null);
    setDraft("");

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: trimmed };
    const assistantId = crypto.randomUUID();
    const assistantMsg: ChatMessage = { id: assistantId, role: "assistant", content: "", traces: [] };
    const next = [...messages, userMsg, assistantMsg];
    setMessages(next);
    setStreaming(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: next
            .filter((m) => m.content.trim())
            .map((m) => ({ role: m.role, content: m.content })),
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.message || "Chat is unavailable.");
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error("No stream returned.");
      const decoder = new TextDecoder();
      let buffer = "";

      const applyEvent = (event: any) => {
        if (event.type === "text" && typeof event.text === "string") {
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + event.text } : m))
          );
        } else if (event.type === "tool_trace") {
          const trace = event as ChatToolTrace;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, traces: [...(m.traces ?? []), trace] } : m
            )
          );
          onToolComplete(trace);
        } else if (event.type === "error") {
          setError(event.message || "Agent error.");
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              applyEvent(JSON.parse(line.slice(6)));
            } catch {
              // Ignore malformed fragment.
            }
          }
        }
      }
    } catch {
      setError("Connection to Genie was interrupted.");
    } finally {
      setStreaming(false);
    }
  }

  return (
    <Card className="flex h-full min-h-[520px] flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b border-[var(--color-border-subtle)] px-5 py-3">
        <Sparkles size={16} className="text-[var(--color-brand-primary)]" />
        <span className="font-display text-sm font-semibold text-[var(--color-text-primary)]">Genie</span>
        <span className="ml-auto text-xs text-[var(--color-text-muted)]">
          {streaming ? "Working…" : "Diet & allergen guarded"}
        </span>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
        {messages.length === 0 ? (
          <div className="mx-auto max-w-[640px] pt-8">
            <h2 className="font-display text-2xl font-semibold text-[var(--color-text-primary)]">
              What are you craving?
            </h2>
            <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
              Tell me a cuisine, dish, spice level, budget, or ETA. I check your diet and allergens on every item.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              {["Spicy veg under ₹400", "Light Jain lunch", "Order my usual"].map((s) => (
                <Button key={s} variant="outline" size="sm" onClick={() => send(s)} disabled={streaming}>
                  {s}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
              <div className={m.role === "user" ? "max-w-[85%]" : "w-full max-w-[640px]"}>
                {m.content && (
                  <div
                    className={`rounded-[var(--radius-card)] px-4 py-3 text-sm leading-relaxed ${
                      m.role === "user"
                        ? "bg-[var(--color-bg-accent-tint)] text-[var(--color-text-primary)]"
                        : "border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)]"
                    }`}
                  >
                    <span className="whitespace-pre-wrap">{m.content}</span>
                  </div>
                )}
                {m.traces && m.traces.length > 0 && (
                  <div className="mt-2 space-y-1.5">
                    {m.traces.map((t, i) => (
                      <ToolTracePill key={`${m.id}-${i}`} trace={t} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>

      {error && (
        <p className="mx-5 mb-2 rounded-[var(--radius-button)] border border-[var(--color-guardrail-border)] bg-[var(--color-guardrail-bg)] px-3 py-2 text-xs text-[var(--color-guardrail-text)]">
          {error}
        </p>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
        className="flex items-center gap-2 border-t border-[var(--color-border-subtle)] px-4 py-3"
      >
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask Genie to find dishes, edit your cart, or preview an order…"
          aria-label="Message Genie"
          disabled={streaming}
        />
        <Button type="submit" disabled={streaming || !draft.trim()} aria-label="Send message">
          <Send size={16} />
          <span className="hidden sm:inline">Send</span>
        </Button>
      </form>
    </Card>
  );
}
