import { setTimeout as delay } from "node:timers/promises";
import { isStepCount, streamText, type LanguageModelUsage, type LanguageModel, type ModelMessage, type ToolSet, type ToolCallPart } from "ai";
import { createLogger, type Logger } from "../logging.ts";
import type { Config } from "../config/schema.ts";
import { pinnedInstructions, type SessionHandle, type SessionLog } from "../session/store.ts";
import type { SessionEvent } from "../session/events.ts";
import type { ExecutionJournal } from "../journal/journal.ts";
import type { ToolContext } from "../tools/types.ts";
import { costOf } from "../providers/pricing.ts";
import { BudgetExceededError, turnBudget } from "../session/usage.ts";
import { composeWindow, type WindowResult } from "../context/window.ts";
import { estimateMessageTokens, estimateMessagesTokens, estimateTokens } from "../context/tokens.ts";
import { compact } from "../context/compaction.ts";
import type { Memory } from "../memory/index.ts";
import { Governor, DoomLoopError, stableSignature } from "./governor.ts";
import { redactSecrets } from "../privacy/index.ts";

export type RunnerEvent =
  | { kind: "run-start"; runId: string; sessionId: string; model: string }
  | { kind: "text-delta"; text: string }
  | { kind: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | { kind: "tool-input-delta"; id: string; delta: string }
  | { kind: "tool-result"; toolCallId: string; toolName: string; output: string; isError?: boolean }
  | { kind: "step-finish"; index: number; usage: LanguageModelUsage; finishReason: string; costUsd: number; model?: string; unpriced?: boolean }
  | { kind: "finish"; text: string; usage: LanguageModelUsage; finishReason: string; costUsd: number }
  | { kind: "error"; message: string; fatal?: boolean };

export { BudgetExceededError };

export interface RunTurnOptions {
  /** New user prompt; omit to continue the existing conversation. */
  prompt?: string;
  internalPrompt?: boolean;
  system: string;
  model: LanguageModel;
  modelRef: string;
  tools: ToolSet;
  maxSteps?: number;
  signal?: AbortSignal;
  memory?: Memory;
  contextLimitTokens?: number;
  forceCompact?: boolean;
  compactRetry?: number;
  onEvent?: (e: RunnerEvent) => void;
}

export interface RunTurnResult {
  text: string;
  finishReason: string;
  usage: LanguageModelUsage;
  costUsd: number;
  runId: string;
}

/** One agent turn: model loop with tools, journaling, cost tracking, JSONL persistence. */
export async function runTurn(
  opts: RunTurnOptions & {
    session: SessionHandle;
    sessionLog: SessionLog;
    journal: ExecutionJournal;
    toolCtx: ToolContext;
    config: Config;
    log?: Logger;
  },
): Promise<RunTurnResult> {
  const log = opts.log ?? createLogger("agent");
  const runId = opts.toolCtx.runId;
  const checkCancelled = () => {
    if (opts.signal?.aborted) {
      opts.journal.finishRun(runId, "interrupted");
      opts.signal.throwIfAborted();
    }
  };
  checkCancelled();
  let events = await opts.sessionLog.readAll(opts.session.id);
  let budget;
  try {
    budget = turnBudget(opts.config, opts.modelRef, events);
  } catch (error) {
    opts.journal.finishRun(runId, "failed");
    throw error;
  }
  const { pricing, limit, spent } = budget;
  opts.onEvent?.({ kind: "run-start", runId, sessionId: opts.session.id, model: opts.modelRef });

  if (opts.prompt !== undefined) {
    events.push(await opts.sessionLog.append(opts.session, {
      type: "message", role: "user", content: opts.prompt, meta: opts.internalPrompt ? { internal: true } : undefined,
    }));
  }
  const liveEvents = events;

  // ContextOS: refresh recalled memory + prior summary, then compose the window.
  const priorCompaction = [...liveEvents].reverse().find((e) => e.type === "compaction") as { summary: string; upToSeq: number } | undefined;
  const memoryLines: string[] = [];
  if (opts.memory) {
    const query = opts.prompt ?? "";
    const recalled = query ? await opts.memory.recall(query, 6) : [];
    for (const r of recalled) memoryLines.push(`- [${r.kind}] ${r.title}`);
  }
  const window: WindowResult = await composeWindow({
    events: liveEvents.filter((e) => e.type === "message" && (!priorCompaction || e.seq > priorCompaction.upToSeq)),
    system: opts.system,
    memoryLines,
    priorSummary: priorCompaction ? priorCompaction.summary : null,
    config: opts.config,
    contextLimitTokens: opts.contextLimitTokens,
    summarizer: async (msgs) => (await compact(msgs, { model: undefined })).summary,
    forceCompact: opts.forceCompact,
  });
  const history = window.messages;
  // A retry can compact the prompt itself, leaving only tool exchanges in the live window.
  if (opts.internalPrompt && !history.some((message) => message.role === "user")) {
    for (let i = liveEvents.length - 1; i >= 0; i--) {
      const event = liveEvents[i];
      if (event.type === "message" && event.role === "user") {
        history.unshift({ role: "user", content: event.content });
        break;
      }
    }
  }
  if (window.compactedUpToSeq && window.summary) {
    await opts.sessionLog.append(opts.session, {
      type: "compaction",
      summary: [priorCompaction?.summary, window.summary].filter(Boolean).join("\n").slice(-6000),
      upToSeq: window.compactedUpToSeq,
    });
  }

  const maxSteps = opts.maxSteps ?? 64;
  let totalUsage: LanguageModelUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
  };
  let costCents = spent;
  let textParts = "";
  let finishReason = "unknown";
  let streamError: string | undefined;

  // Track per-step assistant text/tool calls for persistence.
  let stepText = "";
  let stepFlushed = false;
  const pendingToolCalls: ToolCallPart[] = [];
  let stepIndex = -1;
  const governor = new Governor({
    log,
    maxRepeats: opts.config.governor?.maxRepeats,
    maxRepeatsToStop: opts.config.governor?.maxRepeatsToStop,
    maxConsecutive: opts.config.governor?.maxConsecutive,
  });
  const callSignatures = new Map<string, { tool: string; input: unknown }>();
  const applyGovernor = (toolCallId: string, ok: boolean): RunTurnResult | undefined => {
    const rec = callSignatures.get(toolCallId);
    if (!rec) return undefined;
    const verdict = governor.record(rec.tool, rec.input, ok);
    if (verdict.action === "stop") {
      const message = verdict.message ?? "doom loop";
      opts.onEvent?.({ kind: "error", message, fatal: true });
      opts.journal.finishRun(runId, "failed");
      throw new DoomLoopError(message);
    }
    return undefined;
  };

  const flushAssistant = async () => {
    if (stepFlushed) return;
    stepFlushed = true;
    await opts.sessionLog.append(opts.session, {
      type: "message",
      role: "assistant",
      content: stepText,
      parts: [...pendingToolCalls],
    });
    stepText = "";
    pendingToolCalls.length = 0;
  };

  const controller = new AbortController();
  checkCancelled();

  // AI SDK carries prepared messages forward. Always attach pins to the original user text.
  const task = history.filter((message) => message.role === "user").at(-1)?.content;
  const result = streamText({
    model: opts.model,
    system: window.system,
    messages: history.filter((m) => m.role !== "system"),
    tools: opts.tools,
    toolChoice: "auto",
    stopWhen: [isStepCount(maxSteps), ({ steps }) => limit > 0 && spent + steps.reduce((sum, step) => sum + costOf({
      inputTokens: step.usage.inputTokens ?? 0, outputTokens: step.usage.outputTokens ?? 0,
    }, pricing) * 100, 0) >= limit],
    prepareStep: ({ messages }) => {
      // Pin user guidance at user priority, without persisting duplicate prompt text or splitting tool pairs.
      const pins = pinnedInstructions(opts.session);
      let next = messages;
      if (pins) {
        next = messages.slice();
        let i = next.length - 1;
        while (i >= 0 && next[i].role !== "user") i--;
        const prompt = next[i];
        if (prompt?.role === "user" && typeof prompt.content === "string") {
          next[i] = { ...prompt, content: (typeof task === "string" ? task : "") + pins };
        } else {
          next.unshift({ role: "user", content: pins.trim() });
        }
      }
      if (opts.contextLimitTokens) next = trimStepMessages(next, window.system, opts.contextLimitTokens, opts.config);
      return next === messages ? {} : { messages: next };
    },
    abortSignal: opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal,
    onError: (e) => {
      log.error("stream error", { error: String(e.error) });
    },
  });

  try {
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta": {
          stepText += part.text;
          textParts += part.text;
          opts.onEvent?.({ kind: "text-delta", text: part.text });
          break;
        }
        case "tool-input-delta": {
          opts.onEvent?.({ kind: "tool-input-delta", id: part.id, delta: part.delta });
          break;
        }
        case "tool-call": {
          stepFlushed = false;
          pendingToolCalls.push({ type: "tool-call", toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
          callSignatures.set(part.toolCallId, { tool: part.toolName, input: part.input });
          opts.onEvent?.({ kind: "tool-call", toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
          break;
        }
        case "tool-result": {
          if (!stepFlushed) await flushAssistant();
          const raw = part.output as { content?: string; isError?: boolean } | string | undefined;
          const isError = typeof raw === "object" && raw !== null && raw.isError === true;
          const output = redactSecrets(
            typeof raw === "string" ? raw : typeof raw?.content === "string" ? raw.content : JSON.stringify(part.output ?? null),
            opts.config.privacy.redactPatterns,
          );
          await opts.sessionLog.append(opts.session, {
            type: "message",
            role: "tool",
            content: [{ toolCallId: part.toolCallId, toolName: part.toolName, text: output, isError }],
          });
          opts.onEvent?.({ kind: "tool-result", toolCallId: part.toolCallId, toolName: part.toolName, output, isError });
          const stop = applyGovernor(part.toolCallId, !isError);
          if (stop) return stop;
          break;
        }
        case "tool-error": {
          if (!stepFlushed) await flushAssistant();
          const message = (part as { error?: unknown }).error instanceof Error ? (part as { error: Error }).error.message : String((part as { error?: unknown }).error);
          await opts.sessionLog.append(opts.session, {
            type: "message",
            role: "tool",
            content: [{ toolCallId: part.toolCallId, toolName: part.toolName, text: `tool error: ${message}`, isError: true }],
          });
          opts.onEvent?.({ kind: "tool-result", toolCallId: part.toolCallId, toolName: part.toolName, output: `tool error: ${message}`, isError: true });
          const stop = applyGovernor(part.toolCallId, false);
          if (stop) return stop;
          break;
        }
        case "finish-step": {
          stepIndex += 1;
          if (!stepFlushed) await flushAssistant();
          stepFlushed = false;
          const usage: LanguageModelUsage = {
            inputTokens: part.usage.inputTokens ?? 0,
            outputTokens: part.usage.outputTokens ?? 0,
            totalTokens: part.usage.totalTokens ?? 0,
            inputTokenDetails: part.usage.inputTokenDetails ?? { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            outputTokenDetails: part.usage.outputTokenDetails ?? { textTokens: 0, reasoningTokens: 0 },
          };
          totalUsage = {
            inputTokens: (totalUsage.inputTokens ?? 0) + (usage.inputTokens ?? 0),
            outputTokens: (totalUsage.outputTokens ?? 0) + (usage.outputTokens ?? 0),
            totalTokens: (totalUsage.totalTokens ?? 0) + (usage.totalTokens ?? 0),
            inputTokenDetails: usage.inputTokenDetails,
            outputTokenDetails: usage.outputTokenDetails,
          };
          finishReason = String(part.finishReason);
          const cost = costOf(
            { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
            pricing,
          );
          costCents += cost * 100;
          opts.onEvent?.({ kind: "step-finish", index: stepIndex, usage, finishReason, costUsd: cost, model: opts.modelRef, unpriced: !pricing });
          await opts.sessionLog.append(opts.session, {
            type: "usage",
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            costUsd: cost,
            model: opts.modelRef,
            meta: { scope: "step", unpriced: !pricing },
          });
          if (opts.config.budgets.stepWarnCents > 0 && cost * 100 > opts.config.budgets.stepWarnCents) {
            log.warn("step cost exceeds budget", { costCents: cost * 100, budgetCents: opts.config.budgets.stepWarnCents });
          }
          break;
        }
        case "error": {
          const message = part.error instanceof Error ? part.error.message : String(part.error);
          streamError = message;
          await opts.sessionLog.append(opts.session, { type: "error", message });
          opts.onEvent?.({ kind: "error", message, fatal: true });
          break;
        }
        default:
          break;
      }
      if (limit > 0 && (costCents > limit || (costCents >= limit && finishReason === "tool-calls"))) {
        controller.abort(new BudgetExceededError(costCents));
        opts.journal.finishRun(runId, "failed");
        await opts.sessionLog.append(opts.session, { type: "journal_entry", runId, stepNo: 0, kind: "budget", status: "exceeded" });
        throw new BudgetExceededError(costCents);
      }
    }
    opts.signal?.throwIfAborted();
    if (streamError) throw new Error(streamError);
    const finalText = await result.text;
    finishReason = await result.finishReason.then(String);
    const finalUsage = (await result.totalUsage) as LanguageModelUsage;
    const finalCost = costOf(
      { inputTokens: finalUsage.inputTokens ?? 0, outputTokens: finalUsage.outputTokens ?? 0 },
      pricing,
    );
    opts.journal.finishRun(runId, "completed");
    await opts.sessionLog.append(opts.session, {
      type: "usage",
      inputTokens: finalUsage.inputTokens ?? 0,
      outputTokens: finalUsage.outputTokens ?? 0,
      costUsd: finalCost,
      model: opts.modelRef,
      meta: { scope: "turn" },
    });
    opts.onEvent?.({ kind: "finish", text: finalText, usage: finalUsage, finishReason, costUsd: finalCost });
    // Post-turn observer (async, never blocks the reply): best-effort.
    if (opts.memory) {
      try {
        events = await opts.sessionLog.readAll(opts.session.id);
        const n = await opts.memory.observer.observe(events.slice(-16), opts.session.id);
        if (n > 0) log.info(`observed ${n} new memories`);
      } catch (err) {
        log.warn("memory observer failed", { error: String(err) });
      }
    }
    return {
      text: finalText,
      finishReason,
      usage: finalUsage,
      costUsd: finalCost,
      runId,
    };
  } catch (err) {
    checkCancelled();
    if (err instanceof BudgetExceededError) throw err;
    const message = (err as Error).message ?? String(err);
    const retry = opts.compactRetry ?? 0;
    if (retry < 3 && isRetryableProviderError(message) && !(err instanceof DoomLoopError)) {
      const tooLarge = /too large|reduce your message/i.test(message);
      await delay(retryWaitMs(message), undefined, { signal: opts.signal }).catch((error) => {
        checkCancelled();
        throw error;
      });
      return runTurn({ ...opts, prompt: undefined, forceCompact: tooLarge || opts.forceCompact, compactRetry: retry + 1 });
    }
    opts.journal.finishRun(runId, "failed");
    await opts.sessionLog.append(opts.session, { type: "error", message });
    throw err;
  }
}

function trimStepMessages(
  messages: ModelMessage[],
  system: string,
  limit: number,
  config: Config,
): ModelMessage[] {
  const tight = limit <= 16_000;
  const headroom = tight ? Math.min(config.contextos.headroomTokens, 300) : config.contextos.headroomTokens;
  const budget = limit - headroom - estimateTokens(system);
  const cap = Math.max(80, Math.min(config.contextos.toolResultSoftCapTokens, tight ? 700 : Infinity, budget / 2) * 4);
  let changed = false;
  const capped = messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    const content = m.content.map((part) => {
      if (!part || typeof part !== "object" || !("output" in part)) return part;
      const { output } = part;
      if (output.type !== "text" && output.type !== "json") return part;
      const text = output.type === "text" ? output.value : JSON.stringify(output.value);
      if (text.length <= cap) return part;
      changed = true;
      return { ...part, output: { type: "text" as const, value: `${text.slice(0, cap)}\n…[truncated; re-read with offset/limit]` } };
    });
    return { ...m, content } as ModelMessage;
  });
  if (estimateMessagesTokens(capped) <= budget) return changed ? capped : messages;

  // Keep the task and as many complete assistant/tool exchanges as fit, newest first.
  let task = capped.length - 1;
  while (task >= 0 && capped[task].role !== "user") task--;
  if (task < 0) return capped;
  let remaining = budget - estimateMessageTokens(capped[task]);
  let start = capped.length;
  while (start > task + 1) {
    let from = start;
    do {
      remaining -= estimateMessageTokens(capped[--from]);
    } while (from > task + 1 && capped[from].role === "tool");
    if (remaining < 0 && start !== capped.length) break;
    start = from;
  }
  return [capped[task], ...capped.slice(start)];
}

function isRetryableProviderError(message: string): boolean {
  return /rate limit|too large|TPM|429|reduce your message/i.test(message);
}

function retryWaitMs(message: string): number {
  const m = message.match(/try again in ([0-9.]+)\s*s/i);
  if (m) return Math.ceil(Number(m[1]) * 1000) + 250;
  if (/too large|reduce your message/i.test(message)) return 500;
  return 20_000;
}
