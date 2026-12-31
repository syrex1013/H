import type { GoalState } from "../agent/goal.ts";
import type { CheckReport } from "../agent/checks.ts";

/**
 * Session transcripts are append-only event logs (JSONL, one JSON object per
 * line) that act as the source of truth; SQLite is only an index. Event types
 * are designed for event-sourcing: replays produce the full conversation,
 * branches, checkpoints, and later ContextOS summaries.
 */
export type SessionEvent =
  | { seq: number; ts: number; type: "pin"; text: string }
  | { seq: number; ts: number; type: "unpin"; pinSeq: number }
  | { seq: number; ts: number; type: "check"; report: CheckReport }
  | { seq: number; ts: number; type: "review"; checkSeq: number; model: string; passed: boolean; text: string }
  | { seq: number; ts: number; type: "goal"; state: GoalState }
  | { seq: number; ts: number; type: "message"; role: "user" | "system"; content: string; meta?: Record<string, unknown> }
  | {
      seq: number;
      ts: number;
      type: "message";
      role: "assistant";
      content: string;
      parts?: unknown[];
      meta?: Record<string, unknown>;
    }
  | {
      seq: number;
      ts: number;
      type: "message";
      role: "tool";
      content: { toolCallId: string; toolName: string; text: string; isError?: boolean }[];
      meta?: Record<string, unknown>;
    }
  | { seq: number; ts: number; type: "checkpoint"; runId?: string; stepRefs: unknown[]; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "compaction"; summary: string; upToSeq: number; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "observation"; id: string; kind: string; title: string; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "branch"; parentId: string; label?: string; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "journal_entry"; runId: string; stepNo: number; kind: string; status: string; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "error"; message: string; code?: string; meta?: Record<string, unknown> }
  | { seq: number; ts: number; type: "usage"; inputTokens: number; outputTokens: number; costUsd: number; model: string; meta?: Record<string, unknown> };

export type SessionEventType = SessionEvent["type"];
export type UserEvent = Extract<SessionEvent, { type: "message" } & { role: "user" | "system" }>;
export type AssistantEvent = Extract<SessionEvent, { type: "message"; role: "assistant" }>;
export type ToolMessageEvent = Extract<SessionEvent, { type: "message"; role: "tool" }>;
