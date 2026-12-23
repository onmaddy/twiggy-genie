"use client";

import * as React from "react";
import { Mic, MicOff, Send, Sparkles, Volume2, VolumeX } from "lucide-react";
import { Button, Card, Input } from "@/components/ui/primitives";
import { ToolTracePill } from "./ToolTrace";
import { OrderTracker } from "./OrderTracker";
import type { ChatMessage, ChatToolTrace } from "@/lib/client-types";

/** Safe lightweight Markdown: **bold**, `code`, and bullet lists — React elements only. */
function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={i} className="font-semibold text-[var(--color-text-primary)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={i}
          className="rounded bg-[var(--color-bg-subtle)] px-1 py-0.5 font-mono text-[0.85em]"
        >
          {part.slice(1, -1)}
        </code>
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
      <ul key={`ul-${blocks.length}`} className="list-disc space-y-1 pl-5">
        {items.map((line, i) => (
          <li key={i}>{renderInline(line)}</li>
        ))}
      </ul>
    );
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const lines = paragraph;
    paragraph = [];
    blocks.push(
      <p key={`p-${blocks.length}`} className="whitespace-pre-wrap">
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
  return <div className="space-y-1.5">{blocks}</div>;
}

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
  const [listening, setListening] = React.useState(false);
  const [speakReplies, setSpeakReplies] = React.useState(false);
  const [speechSupported, setSpeechSupported] = React.useState(false);
  const [ttsSupported, setTtsSupported] = React.useState(false);
  const recognitionRef = React.useRef<any>(null);
  const bottomRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, streaming]);

  React.useEffect(() => {
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    setSpeechSupported(!!SR);
    setTtsSupported(typeof window !== "undefined" && "speechSynthesis" in window);
    return () => {
      try { recognitionRef.current?.stop?.(); } catch {}
    };
  }, []);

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

  function toggleMic() {
    const w = window as any;
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) return;
    if (listening) {
      try { recognitionRef.current?.stop?.(); } catch {}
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
    try { rec.start(); setListening(true); } catch { setListening(false); }
  }

  React.useEffect(() => {
    if (!speakReplies || !ttsSupported || streaming) return;
    const last = [...messages].reverse().find((m) => m.role === "assistant" && m.content.trim());
    if (!last) return;
    // speak only the latest completed assistant message
    const id = last.id;
    const w = window as any;
    if (w.__tgLastSpoken === id) return;
    w.__tgLastSpoken = id;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(last.content.slice(0, 800));
      u.lang = /[\u0900-\u097F]/.test(last.content) ? "hi-IN" : "en-IN";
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
              Tell me a cuisine, dish, spice level, budget, or ETA. I check your diet and allergens on every item. (Hinglish bhi chalega.)
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              {["Spicy veg under ₹400", "Light Jain lunch", "Order my usual", "Is weather ke liye kuch suggest karo"].map((s) => (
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
                    {m.role === "assistant" ? (
                      renderMarkdown(m.content)
                    ) : (
                      <span className="whitespace-pre-wrap">{m.content}</span>
                    )}
                  </div>
                )}
                {m.traces && m.traces.length > 0 && (
                  <div className="mt-2 space-y-1.5">
                    {m.traces.map((t, i) => (
                      <ToolTracePill key={`${m.id}-${i}`} trace={t} />
                    ))}
                  </div>
                )}
                {m.role === "assistant" && placedOrderIdForMessage(m) && (
                  <div className="mt-3">
                    <OrderTracker orderId={placedOrderIdForMessage(m)!} />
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
        {speechSupported && (
          <Button type="button" variant="outline" size="sm" onClick={toggleMic} aria-label={listening ? "Stop voice input" : "Start voice input"} disabled={streaming}>
            {listening ? <MicOff size={16} /> : <Mic size={16} />}
          </Button>
        )}
        {ttsSupported && (
          <Button type="button" variant={speakReplies ? "secondary" : "outline"} size="sm" onClick={() => setSpeakReplies(v => !v)} aria-label={speakReplies ? "Mute spoken replies" : "Speak replies"} title={speakReplies ? "Mute replies" : "Speak replies"}>
            {speakReplies ? <Volume2 size={16} /> : <VolumeX size={16} />}
          </Button>
        )}
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={listening ? "Listening…" : "Ask Genie to find dishes, edit your cart, or preview an order… (Hinglish ok)"}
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
