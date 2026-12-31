import type { Config } from "../config/schema.ts";
import type { SessionEvent } from "../session/events.ts";
import type { ModelMessage } from "ai";
import { estimateMessagesTokens, estimateTokens } from "./tokens.ts";

export interface WindowResult {
  messages: ModelMessage[];
  /** System prompt plus L1 memory and L2 summaries. Never mixed into messages. */
  system: string;
  /** Durable prefix (system + L1 memory + L2 summary) — the cache-stable head. */
  prefixTokens: number;
  liveTokens: number;
  evictedToolResults: number;
  compactedUpToSeq: number | null;
  summary: string | null;
}

interface ToolPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: { type: "text"; value: string };
}

interface ToolMsg {
  role: "tool";
  content: ToolPart[];
}

/**
 * ContextOS (plan §5.1): compose the model window from session events with
 * layered budgeting.
 *
 * L0 system prompt (static) → L1 recalled memory (per-run stable) → L2
 * compaction summary (stable) → L3 recent messages (live) → L4 evicted tool
 * results (paged out, placeholders remain).
 *
 * Eviction keeps assistant/tool pairing valid: tool results are shrunk in
 * place rather than dropped. When eviction can't fit the budget, the oldest
 * slice is compacted into a summary (LLM summarizer or extractive fallback).
 */
export async function composeWindow(opts: {
  events: SessionEvent[];
  system: string;
  memoryLines: string[];
  priorSummary: string | null;
  config: Config;
  contextLimitTokens?: number;
  forceCompact?: boolean;
  summarizer?: (messages: ModelMessage[]) => Promise<string>;
}): Promise<WindowResult> {
  const cfg = opts.config;
  const limit = opts.contextLimitTokens ?? 128_000;
  const tight = limit <= 16_000;
  const headroom = tight ? Math.min(cfg.contextos.headroomTokens, 300) : cfg.contextos.headroomTokens;
  const softCap = tight ? Math.min(cfg.contextos.toolResultSoftCapTokens, 700) : cfg.contextos.toolResultSoftCapTokens;
  const budget = limit - headroom;

  // L3: build messages from events, applying L4 eviction to oversized tool results.
  const messages: (ModelMessage | ToolMsg)[] = [];
  for (const ev of opts.events) {
    if (ev.type !== "message") continue;
    if (ev.role === "user" || ev.role === "system") {
      messages.push({ role: ev.role, content: ev.content });
    } else if (ev.role === "assistant") {
      const text = typeof ev.content === "string" ? ev.content : "";
      const parts = (ev.parts ?? []) as { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }[];
      if (parts.length > 0) {
        const content = [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...parts.map((p) => ({ type: "tool-call" as const, toolCallId: p.toolCallId, toolName: p.toolName, input: p.input })),
        ];
        messages.push({ role: "assistant", content } as ModelMessage);
      } else if (text) {
        messages.push({ role: "assistant", content: text });
      }
    } else {
      const items = (ev.content ?? []) as { toolCallId: string; toolName: string; text: string; isError?: boolean }[];
      const parts = items.map((r) => ({
        type: "tool-result" as const,
        toolCallId: r.toolCallId,
        toolName: r.toolName,
        output: { type: "text" as const, value: estimateTokens(r.text) > softCap ? evictHead(r.text, softCap) : r.text },
      }));
      if (parts.length > 0) messages.push({ role: "tool", content: parts });
    }
  }

  // Evict tool-result bodies oldest-first until under budget (L4 placeholders remain).
  let totalTokens = estimateMessagesTokens(messages);
  let evictedCount = 0;
  for (let i = 0; i < messages.length && totalTokens > budget; i++) {
    const m = messages[i] as ToolMsg;
    if (m.role !== "tool") continue;
    for (const part of m.content) {
      const before = estimateTokens(part.output.value);
      if (before <= 30) continue;
      part.output.value = evict(part.output.value);
      evictedCount++;
      totalTokens = totalTokens - before + estimateTokens(part.output.value);
    }
  }

  // Eviction cannot fit: compact the oldest slice into a summary (L2).
  let compactedUpToSeq: number | null = null;
  let summaryText: string | null = null;
  if (totalTokens > budget || opts.forceCompact) {
    let keep = tight ? Math.max(2, Math.min(4, messages.length - 1)) : Math.max(2, Math.floor(messages.length / 2));
    while (keep < messages.length && messages[messages.length - keep]?.role === "tool") keep += 1;
    const head = messages.slice(0, messages.length - keep);
    if (head.length > 0) {
      const asMessages = head as ModelMessage[];
      const summary = opts.summarizer ? await opts.summarizer(asMessages) : extractiveSummary(asMessages);
      if (summary) {
        summaryText = summary;
        messages.splice(0, messages.length - keep);
        compactedUpToSeq = lastSeqOf(opts.events, head.length);
        totalTokens = estimateMessagesTokens(messages);
      }
    }
  }

  // Cache compiler: stable prefix stays in `system`, never as a messages[] system role
  // (AI SDK rejects system messages in the prompt/messages fields).
  const memoryBlock = opts.memoryLines.length ? `\n\n## Memory (recalled)\n${opts.memoryLines.join("\n")}` : "";
  const priorBlock = opts.priorSummary ? `\n\n## Session summary so far\n${opts.priorSummary}` : "";
  const compactBlock = summaryText ? `\n\n## Compacted earlier turns\n${summaryText}` : "";
  const system = `${opts.system}${priorBlock}${compactBlock}${memoryBlock}`;

  return {
    messages: messages as ModelMessage[],
    system,
    prefixTokens: estimateTokens(system),
    liveTokens: estimateMessagesTokens(messages),
    evictedToolResults: evictedCount,
    compactedUpToSeq,
    summary: summaryText,
  };
}

function evictHead(text: string, keepTokens: number): string {
  const head = text.slice(0, keepTokens * 4);
  return `[paged out: ~${estimateTokens(text)} tokens; first ${keepTokens} tokens:]\n${head}`;
}

function evict(text: string): string {
  return `[evicted tool result; ~${estimateTokens(text)} tokens were here]`;
}

function lastSeqOf(events: SessionEvent[], messageCount: number): number | null {
  let count = 0;
  let last: number | null = null;
  for (const ev of events) {
    if (ev.type !== "message") continue;
    count += 1;
    if (count === messageCount) {
      last = ev.seq;
      break;
    }
  }
  return last;
}

/** Offline extractive fallback: short digest of each message. */
function extractiveSummary(messages: ModelMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "tool") continue; // tool results are noise for the summary
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    lines.push(`${m.role}: ${text.slice(0, 160)}`);
  }
  return lines.join("\n").slice(0, 2000);
}
