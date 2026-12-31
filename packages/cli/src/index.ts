#!/usr/bin/env bun
import { homedir } from "node:os";
import { join as joinPath, resolve as pathResolve } from "node:path";
import {
  BudgetExceededError,
  HarnessContext,
  configPaths,
  findProjectDir,
  forkSession,
  loadConfig,
  migrate,
  openDatabase,
  runAgentTurn,
  SessionStore,
  runElection,
  runGoal,
  modelChain,
  serveMcp,
  undoLast,
  proposeSkills,
  writeSkillProposal,
} from "@h/core";
import type { RunnerEvent } from "@h/core";

export interface CliFlags {
  prompt?: string;
  model?: string;
  yolo: boolean;
  plan: boolean;
  cwd: string;
  dataDir?: string;
  json: boolean;
  continueLast: boolean;
  resume?: string;
  maxSteps?: number;
  maxAttempts?: number;
  testCommand?: string;
  showConfigPaths: boolean;
  help: boolean;
  version: boolean;
  airplane: boolean;
  permissionMode?: "plan" | "default" | "acceptEdits" | "yolo";
  goal?: string;
  elect?: string;
  electN: number;
  command?: string;
  positional: string[];
}

const COMMANDS = new Set(["serve", "undo", "sessions", "mcp", "elect", "fork", "goal", "skills", "doctor"]);

const USAGE = `h — local-first coding harness

Usage:
  h                        open the interactive Pi terminal UI
  h -p "prompt"            run one agent turn (headless)
  h -p -                   read prompt from stdin
  h -c -p "..."            continue the most recent session
  h --resume <id> -p "..." continue a specific session
  h --json -p "..."        emit NDJSON events (one JSON object per line)
  h --goal "..."           plan, implement, test, and review
  h goal -c                resume the latest session's unfinished goal
  h elect "task" --n 3     parallel world-lines, pick by tests
  h undo                   revert last journaled file changes
  h sessions               list sessions
  h serve [--mcp]          local WebUI, or MCP server on stdio
  h fork [--resume id]     branch the current/resumed session
  h skills                 propose SKILL.md files from repeated workflows
  h doctor                 check bun, model, git, data dir

Options:
  -p, --prompt <text>   user prompt ('-' reads stdin)
  -m, --model <ref>     model ref (provider/model-id)
  -c, --continue        continue most recent session in cwd
  -r, --resume <id>     resume a session by id
      --yolo            approve every tool call
      --plan            plan mode (read-only tools)
      --permission-mode <mode>  plan|default|acceptEdits|yolo
      --max-steps <n>   max model steps per turn
      --max-attempts <n>  max implementation attempts per goal
      --test-command <cmd>  goal check command
      --cwd <dir>       working directory (default: .)
      --data-dir <dir>  harness data dir (default: ~/.h)
      --json            NDJSON event stream on stdout
      --goal <text>     long-horizon goal loop
      --airplane        block non-local providers
      --mcp             with serve: expose H as an MCP server
      --n <count>       election line count (default 3)
  -h, --help            this help
  -v, --version         print version`;

export function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    yolo: false,
    plan: false,
    cwd: process.cwd(),
    json: false,
    continueLast: false,
    showConfigPaths: false,
    help: false,
    version: false,
    airplane: false,
    electN: 3,
    positional: [],
  };
  const args = [...argv];
  while (args.length > 0) {
    const a = args.shift() as string;
    switch (a) {
      case "-p":
      case "--prompt":
        flags.prompt = args.shift();
        break;
      case "-m":
      case "--model":
        flags.model = args.shift();
        break;
      case "-c":
      case "--continue":
        flags.continueLast = true;
        break;
      case "-r":
      case "--resume":
        flags.resume = args.shift();
        break;
      case "--yolo":
        flags.yolo = true;
        break;
      case "--plan":
        flags.plan = true;
        break;
      case "--permission-mode": {
        const mode = args.shift();
        if (mode !== "plan" && mode !== "default" && mode !== "acceptEdits" && mode !== "yolo") {
          throw new Error(`invalid --permission-mode: ${mode}`);
        }
        flags.permissionMode = mode;
        break;
      }
      case "--max-steps":
      case "--max-attempts": {
        const n = Number(args.shift());
        if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${a} requires a positive integer`);
        if (a === "--max-steps") flags.maxSteps = n;
        else flags.maxAttempts = n;
        break;
      }
      case "--test-command":
        flags.testCommand = args.shift()?.trim();
        if (!flags.testCommand) throw new Error("--test-command requires a command");
        break;
      case "--cwd":
        flags.cwd = pathResolve(args.shift() as string);
        break;
      case "--data-dir":
        flags.dataDir = pathResolve(args.shift() as string);
        break;
      case "--json":
        flags.json = true;
        break;
      case "--goal":
        flags.goal = args.shift()?.trim();
        if (!flags.goal) throw new Error("--goal requires an objective");
        break;
      case "--airplane":
        flags.airplane = true;
        break;
      case "--mcp":
        flags.command = flags.command ?? "serve";
        flags.positional.push("--mcp");
        break;
      case "--n":
        flags.electN = Number(args.shift());
        break;
      case "--config-paths":
        flags.showConfigPaths = true;
        break;
      case "-h":
      case "--help":
        flags.help = true;
        break;
      case "-v":
      case "--version":
        flags.version = true;
        break;
      default:
        if (a.startsWith("-")) {
          throw new Error(`unknown flag: ${a}\n\n${USAGE}`);
        }
        flags.positional.push(a);
    }
  }
  if (flags.positional[0] && COMMANDS.has(flags.positional[0])) {
    flags.command = flags.positional.shift();
  }
  if (flags.command === "elect" && flags.positional.length > 0 && !flags.elect) {
    flags.elect = flags.positional.join(" ");
  }
  if (flags.command === "goal" && flags.positional.length > 0 && !flags.goal) {
    flags.goal = flags.positional.join(" ");
  }
  if (!flags.command && flags.positional.length > 0 && flags.prompt === undefined) {
    flags.prompt = flags.positional.join(" ");
  }
  return flags;
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder().decode(out);
}

function isTty(): boolean {
  return process.stdout.isTTY;
}

function emitJson(e: RunnerEvent | Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(e)}\n`);
}

function emitTextEvent(e: RunnerEvent): void {
  if (e.kind === "text-delta") {
    process.stdout.write(e.text);
  } else if (e.kind === "tool-call") {
    process.stderr.write(`⏺ ${e.toolName}(${Object.keys(e.input as object).length} keys)\n`);
  } else if (e.kind === "tool-result") {
    const head = e.output.length > 200 ? `${e.output.slice(0, 200)}…` : e.output;
    process.stderr.write(`  ↳ ${head.replace(/\n/g, "\n  ")}\n`);
  } else if (e.kind === "error") {
    process.stderr.write(`error: ${e.message}\n`);
  } else if (e.kind === "finish") {
    process.stderr.write(`\n[finish: ${e.finishReason} · $${e.costUsd.toFixed(4)} · in=${e.usage.inputTokens} out=${e.usage.outputTokens}]\n`);
  }
}

export async function main(argv: string[]): Promise<number> {
  let flags: CliFlags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 2;
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`h ${"0.1.0"}\n`);
    return 0;
  }
  if (flags.showConfigPaths) {
    process.stdout.write(`${JSON.stringify(configPaths(flags.cwd), null, 2)}\n`);
    return 0;
  }

  let prompt = flags.prompt;
  if (prompt === "-") prompt = await readStdin();

  const config = loadConfig(flags.cwd);
  if (flags.airplane) config.privacy.airplane = true;
  const approvalMode = flags.yolo ? "yolo" : flags.plan ? "plan" : (flags.permissionMode ?? config.approval.mode);
  const dataDir = flags.dataDir ?? process.env.H_DATA_DIR ?? pathResolve(joinPath(homedir(), ".h"));

  const makeCtx = (interactive: boolean) =>
    new HarnessContext({
      config: { ...config, approval: { ...config.approval, mode: approvalMode } },
      cwd: flags.cwd,
      dataDir,
      sessionId: flags.resume,
      continueLast: flags.continueLast,
      interactive,
    });

  if (flags.command === "undo") {
    flags.continueLast = flags.continueLast || !flags.resume;
    const ctx = makeCtx(false);
    await ctx.init();
    const result = await undoLast(ctx.journal, ctx.session.id);
    process.stdout.write(result.reverted.length ? `${result.reverted.join("\n")}\n` : "nothing to undo\n");
    return 0;
  }
  if (flags.command === "sessions") {
    const db = openDatabase(joinPath(dataDir, "h.db"));
    migrate(db);
    const store = new SessionStore(db);
    const projectId = store.upsertProject(findProjectDir(flags.cwd));
    for (const row of store.listSessions(projectId, 30)) {
      process.stdout.write(`${row.id}\t${row.title || "-"}\t${new Date(row.updated_at).toISOString()}\n`);
    }
    return 0;
  }
  if (flags.command === "skills") {
    const ctx = new HarnessContext({
      config: { ...config, approval: { ...config.approval, mode: approvalMode } },
      cwd: flags.cwd,
      dataDir,
      continueLast: true,
      interactive: false,
    });
    try {
      await ctx.init();
    } catch {
      process.stdout.write("no previous session in this project\n");
      return 0;
    }
    const events = await ctx.sessionLog.readAll(ctx.session.id);
    const proposals = proposeSkills(events, 2);
    if (proposals.length === 0) {
      process.stdout.write("no repeated workflows yet\n");
      return 0;
    }
    for (const p of proposals) {
      const path = await writeSkillProposal(findProjectDir(flags.cwd), p);
      process.stdout.write(`${p.name} x${p.count} -> ${path}\n`);
    }
    return 0;
  }
  if (flags.command === "fork") {
    flags.continueLast = flags.continueLast || !flags.resume;
    const ctx = makeCtx(false);
    await ctx.init();
    const forked = await forkSession(ctx.sessionLog, ctx.session.store, {
      parentId: ctx.session.id,
      cwd: flags.cwd,
      label: flags.positional[0],
    });
    process.stdout.write(`${forked.id}\n`);
    return 0;
  }
  if (flags.command === "doctor") {
    const model = config.models.main ?? "(auto/none)";
    const providers = Object.keys(config.providers).join(", ") || "(none)";
    process.stdout.write(`h 0.1.0\nbun ${Bun.version}\ncwd ${flags.cwd}\ndata ${dataDir}\nproviders ${providers}\nmodel ${model}\nrg ${Bun.which("rg") ?? "missing"}\ngit ${Bun.which("git") ?? "missing"}\n`);
    return config.models.main || Object.keys(config.providers).length ? 0 : 1;
  }
  if (flags.command === "serve" || flags.command === "mcp") {
    const ctx = makeCtx(false);
    if (flags.command === "mcp" || flags.positional.includes("--mcp")) {
      await serveMcp(ctx);
      return 0;
    }
    const { serveWeb } = await import("@h/web");
    await serveWeb({ cwd: flags.cwd, dataDir });
    return 0;
  }
  if (flags.goal || flags.command === "goal") {
    if (!flags.goal && !flags.continueLast && !flags.resume) {
      process.stderr.write("Use h goal <objective> or h goal -c to resume.\n");
      return 2;
    }
    const ctx = makeCtx(false);
    if (flags.model) config.models.main = modelChain(config, flags.model)[0];
    let resumeHint = "";
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const result = await runGoal(ctx, flags.goal, {
        maxSteps: flags.maxSteps, maxAttempts: flags.maxAttempts, testCommand: flags.testCommand,
        signal: controller.signal, onEvent: flags.json ? emitJson : undefined,
        onProgress: (state) => {
          if (state.status === "paused") {
            resumeHint = `Resume with h goal -r ${ctx.session.id}${flags.testCommand ? " and repeat --test-command" : ""}\n`;
          }
          if (flags.json) emitJson({ kind: "goal-progress", sessionId: ctx.session.id, state });
          else if (state.status === "running") process.stderr.write(`[${state.attempt}/${state.maxAttempts}] ${state.phase}\n`);
        },
      });
      if (flags.json) emitJson({ kind: "goal-result", sessionId: ctx.session.id, ...result });
      else {
        const status = result.status === "paused" ? "PAUSED" : result.ok ? "PASS" : "FAIL";
        process.stdout.write(`${status} attempts=${result.attempts} plan=${result.planPath}\n${result.text}\n`);
        if (resumeHint) process.stdout.write(resumeHint);
      }
      return controller.signal.aborted ? 130 : result.ok ? 0 : 1;
    } catch (error) {
      process.stderr.write(`h: ${error instanceof Error ? error.message : String(error)}\n${flags.json ? "" : resumeHint}`);
      return 1;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
  if (flags.elect || flags.command === "elect") {
    const ctx = makeCtx(false);
    const result = await runElection(ctx, flags.elect ?? flags.positional.join(" "), { n: flags.electN });
    process.stdout.write(`winner=${result.winner}\n`);
    for (const line of result.lines) process.stdout.write(`line ${line.index} testsOk=${line.testsOk}\n`);
    return 0;
  }

  if (prompt === undefined) {
    if (isTty()) {
      try {
        const tui = await import("@h/tui/app");
        await tui.runTuiApp(makeCtx(true), {
          modelRef: flags.model, maxSteps: flags.maxSteps, maxAttempts: flags.maxAttempts, testCommand: flags.testCommand,
        });
        return 0;
      } catch (error) {
        process.stderr.write(`h: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    }
    process.stderr.write("no prompt given; use -p \"...\" or -p -\n");
    return 2;
  }

  const interactive = false;
  const ctx = new HarnessContext({
    config: { ...config, approval: { ...config.approval, mode: approvalMode } },
    cwd: flags.cwd,
    dataDir,
    sessionId: flags.resume,
    continueLast: flags.continueLast,
    interactive,
  });

  const events: RunnerEvent[] = [];
  const onEvent = (e: RunnerEvent): void => {
    events.push(e);
    if (flags.json) emitJson(e);
    else emitTextEvent(e);
  };

  try {
    const result = await runAgentTurn(ctx, {
      prompt,
      modelRef: flags.model,
      maxSteps: flags.maxSteps,
      onEvent,
    });
    if (flags.json) {
      emitJson({ kind: "result", sessionId: result.sessionId, text: result.text, finishReason: result.finishReason, usage: result.usage, costUsd: result.costUsd, runId: result.runId });
    } else {
      process.stdout.write("\n");
    }
    return 0;
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      process.stderr.write(`error: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`error: ${(err as Error).message}\n`);
    if (process.env.H_DEBUG) process.stderr.write((err as Error).stack ?? "");
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
