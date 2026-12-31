import type { ToolSet } from "ai";
import { HarnessContext } from "../harness/context.ts";
import { runTurn, type RunnerEvent, type RunTurnResult } from "./runner.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { type LoadedModel } from "../providers/registry.ts";
import { loadModelWithFallback } from "../providers/router.ts";
import type { ModelMessage } from "ai";

export interface AgentTurnOptions {
  /** New user prompt; omit to continue the existing conversation. */
  prompt?: string;
  goalPhase?: "plan" | "build";
  sessionId?: string;
  maxSteps?: number;
  modelRef?: string;
  signal?: AbortSignal;
  onEvent?: (e: RunnerEvent) => void;
}

export interface AgentTurnResult extends RunTurnResult {
  sessionId: string;
}

/**
 * Run one agent turn: persist, reconcile the previous interrupted run, load a
 * model, and drive the model/tool loop.
 */
export async function runAgentTurn(ctx: HarnessContext, opts: AgentTurnOptions): Promise<AgentTurnResult> {
  await ctx.init();
  await ctx.reconcilePreviousRuns();
  opts.signal?.throwIfAborted();
  await ctx.hooks.emit("turn:start", { prompt: opts.prompt, sessionId: ctx.session.id });

  const modelRef = opts.modelRef ?? ctx.opts.config.models.main ?? "main";
  if (!opts.modelRef && !ctx.opts.config.models.main) {
    throw new Error("no model configured: set models.main in config (e.g. {\"models\": {\"main\": \"openai-compatible/...\"}}) or pass --model");
  }
  const loaded: LoadedModel = await loadModelWithFallback(ctx.opts.config, opts.modelRef ?? "main");
  const groq = loaded.spec.provider === "groq" || loaded.spec.ref.startsWith("groq/");
  if (groq) {
    ctx.opts.config.contextos.toolResultSoftCapTokens = Math.min(ctx.opts.config.contextos.toolResultSoftCapTokens, 500);
    ctx.toolCtx.config = ctx.opts.config;
  }
  const tools: ToolSet = ctx.registry.toAiTools(ctx.toolCtx);
  if (opts.goalPhase === "plan") {
    for (const name of Object.keys(tools)) {
      if (ctx.registry.get(name)?.category !== "read" || name === "exitplanmode") delete tools[name];
    }
  }
  const extra = ctx.skillSection();
  const system = buildSystemPrompt(ctx.opts.config, ctx.opts.cwd, extra ? [extra] : []);

  opts.signal?.throwIfAborted();
  await ctx.beginRun();
  const result = await runTurn({
    prompt: opts.prompt,
    internalPrompt: !!opts.goalPhase,
    system,
    model: loaded.model,
    modelRef: loaded.spec.ref,
    tools,
    maxSteps: opts.maxSteps,
    contextLimitTokens: groq ? 4_000 : ctx.opts.config.contextos.windowTokens ?? (opts.goalPhase ? 128_000 : undefined),
    signal: opts.signal,
    memory: ctx.memory,
    onEvent: opts.onEvent,
    session: ctx.session,
    sessionLog: ctx.sessionLog,
    journal: ctx.journal,
    toolCtx: ctx.toolCtx,
    config: ctx.opts.config,
    log: ctx.log,
  });
  await ctx.hooks.emit("turn:end", { sessionId: ctx.session.id, finishReason: result.finishReason });
  return { ...result, sessionId: ctx.session.id };
}

export type { RunnerEvent } from "./runner.ts";
export type { ModelMessage };
