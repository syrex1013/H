import type { SessionEvent } from "../session/events.ts";
import type { ObservationKind, ObservationStore, RememberInput } from "./store.ts";
import type { EmbeddingProvider } from "./embeddings.ts";

export interface Extractor {
  /** Post-turn observer: derive observations from recent events (async, never throws). */
  observe(events: SessionEvent[], sessionId: string): Promise<RememberInput[]>;
}

/** Heuristic extractor used when no fast model is configured: zero-cost, deterministic. */
export class HeuristicExtractor implements Extractor {
  async observe(events: SessionEvent[], sessionId: string): Promise<RememberInput[]> {
    const out: RememberInput[] = [];
    const lastUser = [...events].reverse().find((e): e is Extract<SessionEvent, { type: "message"; role: "user" | "system" }> => e.type === "message" && e.role === "user");
    const assistantMsgs = events.filter((e): e is Extract<SessionEvent, { type: "message"; role: "assistant" }> => e.type === "message" && e.role === "assistant" && typeof e.content === "string" && e.content.length > 0);
    const toolMsgs = events.filter((e): e is ExtractedToolEvent => e.type === "message" && e.role === "tool");

    if (lastUser && typeof lastUser.content === "string" && /prefer|always|never|remember that|keep in mind/i.test(lastUser.content)) {
      out.push({ kind: "preference", title: lastUser.content.slice(0, 120), body: lastUser.content, meta: { source: "user", session_id: sessionId } });
    }
    for (const m of toolMsgs.slice(-8)) {
      if (m.content?.[0]?.isError) continue;
      out.push({
        kind: "fact",
        title: `tool: ${m.content?.[0]?.toolName ?? "unknown"}`,
        body: (m.content?.[0]?.text ?? "").slice(0, 400),
        meta: { source: "tool", session_id: sessionId, tool_call_id: m.content?.[0]?.toolCallId },
      });
    }
    const last = assistantMsgs.at(-1);
    if (last && typeof last.content === "string" && /decided|decision|will use|chose/i.test(last.content)) {
      out.push({ kind: "decision", title: last.content.slice(0, 120), body: last.content.slice(0, 400), meta: { source: "assistant", session_id: sessionId } });
    }
    return out;
  }
}

type ExtractedToolEvent = Extract<SessionEvent, { type: "message"; role: "tool" }>;

/**
 * LLM extractor using the fast tier; prompts for durable facts. Falls back to
 * heuristics when no model is available. The output shape is strict JSON.
 */
export class LlmExtractor implements Extractor {
  constructor(
    private opts: {
      model: { doGenerate: (opts: unknown) => Promise<unknown> } & object;
      modelRef: string;
      fallback: Extractor;
      log?: (msg: string, meta?: unknown) => void;
    },
  ) {}

  async observe(events: SessionEvent[], sessionId: string): Promise<RememberInput[]> {
    try {
      const tail = events
        .filter((e) => e.type === "message")
        .slice(-12)
        .map((e) => {
          const m = e as { role: string; content: unknown };
          const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content)?.slice(0, 800) ?? "";
          return `${m.role}: ${text.slice(0, 600)}`;
        })
        .join("\n");
      const prompt = [
        "Extract durable facts, decisions, preferences, and constraints from this conversation segment.",
        'Reply with JSON: {"observations":[{"kind":"fact|decision|preference|constraint|pattern","title":string,"body":string}]}',
        "No commentary. If nothing durable, return empty list.",
        "",
        tail,
      ].join("\n");
      const result = (await this.opts.model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        temperature: 0,
      })) as { text?: { toString(): string } | string };
      const raw = typeof result.text === "string" ? result.text : result.text ? String(result.text) : "";
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return this.opts.fallback.observe(events, sessionId);
      const parsed = JSON.parse(match[0]) as { observations?: { kind: string; title: string; body?: string }[] };
      const allowed: ObservationKind[] = ["fact", "decision", "preference", "constraint", "pattern"];
      return (parsed.observations ?? [])
        .filter((o) => o && o.title && allowed.includes(o.kind as ObservationKind))
        .slice(0, 10)
        .map((o) => ({ kind: o.kind as ObservationKind, title: o.title.slice(0, 200), body: (o.body ?? "").slice(0, 800), meta: { source: "llm", session_id: sessionId } }));
    } catch (err) {
      this.opts.log?.("observer failed; falling back to heuristics", { error: String(err) });
      return this.opts.fallback.observe(events, sessionId);
    }
  }
}

export class MemoryObserver {
  constructor(
    private store: ObservationStore,
    private extractor: Extractor,
    private embeddings: EmbeddingProvider,
  ) {}

  async observe(events: SessionEvent[], sessionId: string): Promise<number> {
    const inputs = await this.extractor.observe(events, sessionId);
    if (inputs.length === 0) return 0;
    const vecs = await this.embeddings.embed(inputs.map((i) => `${i.title}\n${i.body ?? ""}`));
    inputs.forEach((inp, i) => {
      inp.embedding = vecs ? vecs[i] : null;
    });
    for (const input of inputs) this.store.remember(sessionId, input);
    return inputs.length;
  }
}
