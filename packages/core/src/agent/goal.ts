import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findProjectDir } from "../config/index.ts";
import type { HarnessContext } from "../harness/context.ts";
import { redactSecrets } from "../privacy/index.ts";
import { pinnedInstructions } from "../session/store.ts";
import type { SessionEvent } from "../session/events.ts";
import { shortId } from "../util/id.ts";
import { checkSummary, excerpt, inspectCheck, runCheck } from "./checks.ts";
import { runAgentTurn, type RunnerEvent } from "./index.ts";
import { verifyRun } from "./verify.ts";

export const goalPhases = ["plan", "build", "test", "review"] as const;

export interface GoalState {
  objective: string;
  cwd: string;
  phase: typeof goalPhases[number];
  status: "running" | "paused" | "passed" | "failed";
  attempt: number;
  maxAttempts: number;
  testCommand: string;
  planPath: string;
  startSeq: number;
  feedback?: string;
  message?: string;
}

export interface GoalResult {
  ok: boolean;
  attempts: number;
  text: string;
  planPath: string;
  status: GoalState["status"];
}

export interface GoalOptions {
  maxAttempts?: number;
  testCommand?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  onEvent?: (event: RunnerEvent) => void;
  onProgress?: (state: GoalState) => void;
}

export function latestGoal(events: SessionEvent[]): GoalState | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "branch") break;
    if (event.type === "goal") return event.state;
  }
}

/** An omitted objective explicitly resumes the session's last incomplete goal. */
export async function runGoal(ctx: HarnessContext, objective?: string, opts: GoalOptions = {}): Promise<GoalResult> {
  await ctx.init();
  const { config, cwd } = ctx.opts;
  const { signal, onEvent } = opts;
  const saved = objective === undefined ? latestGoal(await ctx.sessionLog.readAll(ctx.session.id)) : undefined;
  if (objective === undefined && (!saved || !["running", "paused"].includes(saved.status))) {
    throw new Error("No unfinished goal in this session.");
  }
  if (objective !== undefined && !objective.trim()) throw new Error("Enter an objective for the goal.");
  const directory = realpathSync(cwd);
  if (saved && saved.cwd !== directory) throw new Error(`Resume this goal from ${saved.cwd} or specify --cwd.`);
  const maxAttempts = opts.maxAttempts ?? saved?.maxAttempts ?? config.goals?.maxAttempts ?? 3;
  const testCommand = opts.testCommand ?? config.goals?.testCommand ?? "bun test";
  if (saved && !opts.testCommand && saved.testCommand !== testCommand) {
    throw new Error("Goal check command changed. Confirm the command with --test-command or set goals.testCommand to the original value.");
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error("Goal attempts must be a positive integer.");
  if (!testCommand.trim()) throw new Error("A test command is required.");
  const planDir = join(findProjectDir(cwd), ".h", "plans");
  let state: GoalState = saved ? { ...saved, maxAttempts, testCommand } : {
    objective: objective!.trim(), cwd: directory, phase: "plan", status: "running", attempt: 1, maxAttempts, testCommand,
    planPath: join(planDir, `${shortId("goal")}.md`), startSeq: ctx.session.seq + 1,
  };
  if (!goalPhases.includes(state.phase) || !Number.isSafeInteger(state.attempt) || state.attempt < 1 || state.attempt > maxAttempts) {
    throw new Error("Invalid goal checkpoint or attempt limit.");
  }
  const clean = (text: string) => excerpt(redactSecrets(text, config.privacy.redactPatterns));
  const checkpoint = async (phase: GoalState["phase"], status: GoalState["status"] = "running", message?: string) => {
    state = { ...state, phase, status, message: message && clean(message) };
    await ctx.sessionLog.append(ctx.session, { type: "goal", state });
    opts.onProgress?.(state);
  };
  const finish = async (status: "paused" | "passed" | "failed", message: string): Promise<GoalResult> => {
    await checkpoint(state.phase, status, message);
    return { ok: status === "passed", status, attempts: state.attempt, text: state.message ?? "", planPath: state.planPath };
  };

  try {
    if (state.phase === "plan") {
      // A restart never writes to a path taken from a saved transcript.
      if (saved) state.planPath = join(planDir, `${shortId("goal")}.md`);
      if (!saved && !ctx.session.store.getSession(ctx.session.id)?.title &&
        (!ctx.session.seq || (await ctx.sessionLog.readAll(ctx.session.id)).every((entry) => entry.type === "pin" || entry.type === "unpin"))) {
        ctx.session.store.updateSession(ctx.session.id, { title: clean(state.objective).replace(/[\x00-\x20\x7f-\x9f]+/g, " ").slice(0, 72) });
      }
      await checkpoint("plan");
      const mode = config.approval.mode;
      ctx.toolCtx.setApprovalMode?.("plan");
      let plan;
      try {
        plan = await runAgentTurn(ctx, {
          prompt: `Inspect the project. Write a concise implementation checklist with measurable acceptance criteria. Do not edit files. Check command: ${testCommand}\n\nGoal: ${state.objective}`,
          goalPhase: "plan", maxSteps: Math.min(12, opts.maxSteps ?? 12), signal, onEvent,
        });
      } finally {
        ctx.toolCtx.setApprovalMode?.(mode);
      }
      signal?.throwIfAborted();
      if (!plan.text.trim() || plan.finishReason !== "stop") throw new Error("Planner did not finish a checklist. Check the step limit and resume.");
      await mkdir(planDir, { recursive: true });
      const checklist = redactSecrets(`# Goal\n\n${state.objective}\n\n# Plan\n\n${plan.text}\n`, config.privacy.redactPatterns);
      await writeFile(state.planPath, checklist, { flag: "wx", mode: 0o600 });
      ctx.ledger.record({ sessionId: ctx.session.id, kind: "decision", summary: `Plan saved to ${state.planPath}`, rationale: clean(state.objective).slice(0, 200) });
    }
    // A resumed review must check the current files again before claiming success.
    let needsBuild = state.phase !== "test" && state.phase !== "review";
    while (true) {
      signal?.throwIfAborted();
      if (config.approval.mode === "plan") {
        state = { ...state, phase: needsBuild ? "build" : "test" };
        return finish("paused", "Plan mode is read-only. Choose an editing mode before continuing.");
      }
      if (needsBuild) {
        await checkpoint("build", "running", state.feedback);
        const prompt = [
          `Goal: ${state.objective}`,
          `Read the checklist in ${state.planPath}. Inspect the current files and existing work first. Implement the remaining items without repeating completed actions.`,
          "Use the todo tool to track progress. Mark verified items done and preserve unrelated project tasks. After context compaction, consult the plan and list current todos.",
          `Verify changes. H will run ${testCommand} and review the evidence.`,
          state.feedback && `Previous check failed. Diagnose and fix the root cause:\n${state.feedback}`,
        ].filter(Boolean).join("\n\n");
        await runAgentTurn(ctx, { prompt, goalPhase: "build", maxSteps: opts.maxSteps, signal, onEvent });
      }
      signal?.throwIfAborted();
      await checkpoint("test");
      const check = await runCheck(ctx, testCommand, signal, state);
      if (!check.report) return finish("paused", check.denied);
      signal?.throwIfAborted();
      const { report, evidence, diff } = check;
      const testSummary = checkSummary(report);
      let failure = evidence;
      if (report.exitCode === 0 && !report.timedOut) {
        if (report.files.some((file) => file.changedDuring)) {
          return finish("paused", "A recorded file changed during checks. Inspect /proof and rerun checks before review.");
        }
        await checkpoint("review", "running", testSummary);
        const instructions = pinnedInstructions(ctx.session);
        const verdict = await verifyRun(ctx, { goal: state.objective, diff, tests: evidence }, { signal, onEvent });
        signal?.throwIfAborted();
        const files = await inspectCheck(cwd, report);
        if (files.some((file, i) => report.files[i].digest && file.state !== "unchanged")
          || instructions !== pinnedInstructions(ctx.session)) {
          return finish("paused", "Files or pinned instructions changed during review. Resume to check the current work.");
        }
        await ctx.sessionLog.append(ctx.session, {
          type: "review", checkSeq: check.seq, model: verdict.modelRef, passed: verdict.ok, text: clean(verdict.text),
        });
        const result = `${verdict.modelRef} · ${verdict.ok ? "PASS" : "FAIL"}`;
        ctx.ledger.record({ sessionId: ctx.session.id, kind: "review", summary: result, rationale: clean(verdict.text) });
        const detail = verdict.text.replace(/^(PASS|FAIL)(?:\r?\n|$)/, "").trim();
        if (verdict.ok) return finish("passed", `${testSummary}\n${result}\n${detail}`.trim());
        failure = clean(`${result}\n${detail || "No supporting review evidence."}`);
      }
      if (state.attempt >= state.maxAttempts) return finish("failed", failure);
      state = { ...state, attempt: state.attempt + 1, feedback: failure };
      needsBuild = true;
    }
  } catch (error) {
    if (signal?.aborted) return finish("paused", "Interrupted by user.");
    await checkpoint(state.phase, "paused", error instanceof Error ? error.message : String(error));
    throw error;
  }
}
