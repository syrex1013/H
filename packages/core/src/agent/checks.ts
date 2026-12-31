import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { findProjectDir } from "../config/index.ts";
import type { HarnessContext } from "../harness/context.ts";
import { fileDigest } from "../journal/files.ts";
import type { JournalStepRow } from "../journal/journal.ts";
import { isSecretPath, redactSecrets } from "../privacy/index.ts";
import type { GoalState } from "./goal.ts";

interface FileStamp {
  path: string;
  digest?: string;
  differsFromEdit?: boolean;
  changedDuring?: boolean;
}

export interface CheckReport {
  command: string;
  cwd: string;
  exitCode: number;
  timedOut: boolean;
  elapsedMs: number;
  output: string;
  files: FileStamp[];
  attempt?: number;
  goalSeq?: number;
}

export function checkSummary(report: CheckReport) {
  return `${report.command} · ${report.timedOut ? "timed out" : `exit ${report.exitCode}`}`;
}

export function excerpt(text: string, limit = 4000) {
  if (text.length <= limit) return text;
  return text.slice(0, limit / 2) + "\n…\n" + text.slice(-limit / 2);
}

function inProject(name: string) {
  return name && !isAbsolute(name) && name !== ".." && !name.startsWith(".." + sep)
    && !name.split(sep).includes(".git") && !isSecretPath(name);
}

// A report may outlive its checkout. Resolve symlinks again on every inspection.
async function fingerprint(root: string, name: string) {
  if (!inProject(name)) return undefined;
  try {
    const file = await realpath(resolve(root, name));
    if (!inProject(relative(root, file))) return undefined;
    const info = await stat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return undefined;
    return fileDigest(await readFile(file));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

export async function inspectCheck(cwd: string, report: CheckReport) {
  if (report.cwd && report.cwd !== await realpath(cwd)) {
    return report.files.map((file) => ({ path: file.path, state: "different working directory" }));
  }
  const root = await realpath(findProjectDir(cwd));
  const status = [];
  for (const file of report.files) {
    const current = await fingerprint(root, file.path);
    const state = file.changedDuring ? "changed during check" : current === null ? "missing"
      : !file.digest || !current ? "unavailable" : file.digest === current ? "unchanged" : "changed";
    status.push({ path: file.path, state });
  }
  return status;
}

async function recordedChanges(ctx: HarnessContext, startSeq: number) {
  const events = await ctx.sessionLog.readAll(ctx.session.id);
  const project = findProjectDir(ctx.opts.cwd);
  const runs = new Map<string, Map<number, JournalStepRow>>();
  const edits = new Map<string, { digest?: string; evidence: string[] }>();
  for (const event of events) {
    if (event.seq < startSeq) continue;
    if (event.type === "branch") edits.clear();
    if (event.type !== "journal_entry" || event.status !== "done") continue;
    let steps = runs.get(event.runId);
    if (!steps) {
      steps = new Map(ctx.journal.stepsForRun(event.runId).map((step) => [step.step_no, step]));
      runs.set(event.runId, steps);
    }
    const step = steps.get(event.stepNo);
    if (!step || step.session_id !== ctx.session.id || step.status !== "done") continue;
    const payload = JSON.parse(step.payload_json);
    if (typeof payload.path !== "string") continue;
    const name = relative(project, payload.path);
    if (!inProject(name)) continue;
    // A full rewrite supersedes all earlier versions, including failed attempts.
    const evidence = step.kind === "write_file" ? [] : edits.get(name)?.evidence ?? [];
    evidence.push(`${step.kind} ${step.payload_json}`);
    const digest = typeof event.meta?.digest === "string" ? event.meta.digest : undefined;
    edits.set(name, { digest, evidence });
  }
  return { root: await realpath(project), edits };
}

/** Both autonomous and manual checks use the same permission gate, sandbox and durable evidence. */
export async function runCheck(ctx: HarnessContext, command: string, signal?: AbortSignal, goal?: GoalState) {
  await ctx.init();
  signal?.throwIfAborted();
  if (!command.trim()) throw new Error("A check command is required.");
  const permission = await ctx.toolCtx.approval.decide({ tool: "bash", title: "Run checks", command, goalCheck: !!goal });
  signal?.throwIfAborted();
  if (permission.verdict !== "allow") return { denied: permission.reason ?? "Check command declined." } as const;

  const { config, cwd } = ctx.opts;
  const { root, edits } = await recordedChanges(ctx, goal?.startSeq ?? 1);
  const files: FileStamp[] = [];
  const records: string[] = [];
  for (const [path, edit] of edits) {
    signal?.throwIfAborted();
    const digest = await fingerprint(root, path) ?? undefined;
    const differsFromEdit = !!edit.digest && digest !== edit.digest;
    files.push({ path, digest, differsFromEdit });
    if (differsFromEdit) records.push(`${path}: current file could not be matched to the journal. Obsolete edit evidence withheld.`);
    else records.push(...edit.evidence);
  }
  const started = Date.now();
  const result = await ctx.toolCtx.sandbox.run(command, { cwd, timeoutMs: config.sandbox.bashTimeoutMs, signal });
  const elapsedMs = Date.now() - started;
  signal?.throwIfAborted();
  for (const file of files) {
    if (file.digest && file.digest !== await fingerprint(root, file.path)) file.changedDuring = true;
  }
  const clean = (text: string) => excerpt(redactSecrets(text, config.privacy.redactPatterns));
  const report: CheckReport = {
    command: clean(command), cwd: await realpath(cwd), elapsedMs, files, exitCode: result.exitCode, timedOut: result.timedOut,
    output: clean(`${result.stdout}\n${result.stderr}`.trim()), attempt: goal?.attempt, goalSeq: goal?.startSeq,
  };
  const summary = checkSummary(report);
  const evidence = `${summary}\n${report.output}`.trim();
  const event = await ctx.sessionLog.append(ctx.session, { type: "check", report });
  ctx.ledger.record({ sessionId: ctx.session.id, kind: "test", summary, rationale: evidence });
  return { report, evidence, diff: excerpt(records.join("\n"), 8000), seq: event.seq } as const;
}
