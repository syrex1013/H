import { relative } from "node:path";
import { isSecretPath, sessionUsage, type HarnessContext, type SessionEvent } from "@h/core";

type Check = Extract<SessionEvent, { type: "check" }>;
type Review = Extract<SessionEvent, { type: "review" }>;

/** Older transcripts link edits by SQLite run/step only. Enrich a local copy for the inspector. */
export async function readHistory(ctx: HarnessContext, id: string) {
  const events = await ctx.sessionLog.readAll(id);
  const runs = new Map<string, Map<number, string>>();
  const owners = new Set([id, ...events.filter((e) => e.type === "branch").map((e) => e.parentId)]);
  for (const event of events) {
    if (event.type !== "journal_entry" || event.status !== "done" || event.meta?.path) continue;
    let paths = runs.get(event.runId);
    if (!paths) {
      paths = new Map();
      for (const step of ctx.journal.stepsForRun(event.runId)) {
        if (!owners.has(step.session_id) || step.status !== "done") continue;
        const { path } = JSON.parse(step.payload_json);
        if (typeof path === "string" && !isSecretPath(path)) paths.set(step.step_no, relative(ctx.opts.cwd, path));
      }
      runs.set(event.runId, paths);
    }
    event.meta = { ...event.meta, path: paths.get(event.stepNo) };
  }
  return events;
}

export function summarize(events: SessionEvent[]) {
  const files = new Set<string>();
  const tools = new Map<string, number>();
  const models = new Set<string>();
  const checks: Check[] = [];
  const reviews: Review[] = [];
  const excerpts: string[] = [];
  let calls = 0, failures = 0, compacted = 0;
  let answer = "", outcome = "";
  for (const event of events) {
    if (event.type === "message") {
      if (event.role === "assistant" && event.content) answer = event.content;
      if (event.role === "tool") {
        for (const part of event.content) {
          tools.set(part.toolName, (tools.get(part.toolName) ?? 0) + 1);
          calls++;
          if (part.isError) failures++;
          if (part.isError || part.toolName === "edit") {
            excerpts.push((part.isError ? "! " : "") + part.text.slice(0, 800));
            if (excerpts.length > 3) excerpts.shift();
          }
        }
      }
    } else if (event.type === "journal_entry" && event.status === "done" && typeof event.meta?.path === "string") {
      files.add(event.meta.path);
    } else if (event.type === "usage") models.add(event.model);
    else if (event.type === "compaction") compacted++;
    else if (event.type === "check") checks.push(event);
    else if (event.type === "review") reviews.push(event);
    else if (event.type === "goal") outcome = event.state.status === "running" ? "incomplete" : event.state.status;
    else if (event.type === "error") answer = event.message;
  }
  return { ...sessionUsage(events), files: [...files], models: [...models], tools, calls, failures, compacted, checks,
    reviews, outcome, excerpts, answer: answer.trim().slice(0, 2400) };
}

export type Summary = ReturnType<typeof summarize>;

export function price(summary: Summary) {
  return summary.unpriced && !summary.costUsd ? "unpriced"
    : `$${summary.costUsd.toFixed(4)}${summary.unpriced ? " + unpriced" : ""}`;
}

export function timeline(events: SessionEvent[]) {
  const rows: { title: string; kind: string; seq: number; ts: number; summary: Summary }[] = [];
  let current: { title: string; kind: string; start: number } | undefined;
  const close = (until: number) => {
    if (!current) return;
    const { start, title, kind } = current;
    rows.push({ title, kind, seq: events[until - 1].seq, ts: events[start].ts, summary: summarize(events.slice(start, until)) });
    current = undefined;
  };
  // Only expose turn and goal boundaries, never the gap between a tool call and its result.
  for (const [i, event] of events.entries()) {
    if (event.type === "branch") close(i);
    if (event.type === "message" && event.role === "user" && !event.meta?.internal) {
      close(i);
      current = { title: event.content, kind: "Prompt", start: i };
    }
    if (event.type === "goal") {
      const { phase, objective, status, attempt } = event.state;
      if (status !== "running") close(i + 1);
      else if (phase === "plan" || phase === "build" || !current) {
        close(i);
        current = { title: objective, kind: phase === "plan" ? "Plan" : phase === "build" ? `Build ${attempt}` : `Check ${attempt}`, start: i };
      }
    }
    if (event.type === "check" && !event.report.goalSeq) {
      close(i);
      current = { title: event.report.command, kind: "Check", start: i };
      close(i + 1);
    }
    if (event.type === "usage" && event.meta?.scope === "turn" && current?.kind === "Prompt") close(i + 1);
  }
  close(events.length);
  return rows.reverse();
}

export interface SessionHistory {
  id: string;
  title: string;
  events: SessionEvent[];
}

function ancestors(session: SessionHistory) {
  const ancestors = new Map([[session.id, session.events.length]]);
  for (const event of session.events) {
    if (event.type === "branch") ancestors.set(event.parentId, event.seq - 1);
  }
  return ancestors;
}

export function compareHistory(left: SessionHistory, right: SessionHistory) {
  const other = ancestors(right);
  let shared = 0;
  for (const [id, length] of ancestors(left)) {
    shared = Math.max(shared, Math.min(length, other.get(id) ?? 0));
  }
  return { shared, left: summarize(left.events.slice(shared)), right: summarize(right.events.slice(shared)) };
}
