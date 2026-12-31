import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger, type Logger } from "../logging.ts";
import { sessionId as newSessionId } from "../util/id.ts";
import type { Config } from "../config/schema.ts";
import type { ApprovalRequest } from "../approval/manager.ts";
import type { SessionLog, SessionHandle } from "../session/store.ts";
import type { ExecutionJournal } from "../journal/journal.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { builtinTools } from "../tools/builtin/index.ts";
import type { ToolContext } from "../tools/types.ts";
import { reconcileUnfinishedSteps } from "../journal/reconcile.ts";
import { openMemory, type Memory } from "../memory/index.ts";
import { SubagentPool } from "../agent/subagents.ts";
import { DecisionLedger } from "../ledger/store.ts";
import { HookRegistry } from "../hooks/registry.ts";
import { loadSkills, skillsPromptSection, type Skill } from "../skills/load.ts";
import { findProjectDir } from "../config/index.ts";
import type { McpConnection } from "../mcp/client.ts";

export interface HarnessContextOptions {
  config: Config;
  cwd: string;
  dataDir: string;
  sessionId?: string;
  /** Continue the most recent session in this cwd (ignores sessionId). */
  continueLast?: boolean;
  interactive: boolean;
  /** Called for mutating tool calls; returns true to allow. */
  askTool?: (req: ApprovalRequest) => Promise<boolean>;
  askUser?: (req: { question: string; options?: string[] }) => Promise<string>;
  logger?: Logger;
}

/**
 * Live object graph for one agent run. Owns the session store, journal,
 * approval manager and tool registry.
 */
export class HarnessContext {
  readonly log: Logger;
  sessionLog!: SessionLog;
  session!: SessionHandle;
  registry = new ToolRegistry();
  journal!: ExecutionJournal;
  memory!: Memory;
  pool!: SubagentPool;
  ledger!: DecisionLedger;
  hooks!: HookRegistry;
  skills: Skill[] = [];
  mcp: McpConnection[] = [];
  private ready = false;

  constructor(readonly opts: HarnessContextOptions) {
    this.log = opts.logger ?? createLogger("harness");
  }

  async init(): Promise<void> {
    if (this.ready) return;
    const { openDatabase, migrate } = await import("../store/db.ts");
    const { SessionStore, defaultDbPath } = await import("../store/sessions.ts");
    const { SessionLog } = await import("../session/store.ts");
    const { ExecutionJournal } = await import("../journal/journal.ts");
    const { LocalSandbox } = await import("../sandbox/local.ts");
    const { DockerSandbox } = await import("../sandbox/docker.ts");
    const { ApprovalManager } = await import("../approval/manager.ts");
    const { loadPlugins } = await import("../plugins/load.ts");
    const { connectMcpServers } = await import("../mcp/client.ts");

    const db = openDatabase(join(this.opts.dataDir, "h.db"));
    migrate(db);
    this.memory = openMemory(db, this.opts.config);
    this.ledger = new DecisionLedger(db);
    const store = new SessionStore(db);
    this.journal = new ExecutionJournal(db);
    this.sessionLog = new SessionLog(this.opts.dataDir, store);

    if (this.opts.sessionId) {
      const row = store.getSession(this.opts.sessionId);
      if (!row) throw new Error(`session not found: ${this.opts.sessionId}`);
      this.session = await this.sessionLog.open(this.opts.sessionId);
    } else if (this.opts.continueLast) {
      const projectId = store.upsertProject(findProjectDir(this.opts.cwd));
      const recent = store.listSessions(projectId, 1)[0];
      if (!recent) throw new Error(`no previous session in ${this.opts.cwd}`);
      this.session = await this.sessionLog.open(recent.id);
    } else {
      const id = await this.createSession(store);
      this.session = await this.sessionLog.open(id);
    }

    // Reconcile any runs of this session left running by a previous process.
    this.journal.markInterruptedRuns(this.session.id);

    this.registry.registerAll(builtinTools);
    this.hooks = new HookRegistry(this.opts.config, this.opts.cwd, this.log);
    const projectDir = findProjectDir(this.opts.cwd);
    this.skills = loadSkills(projectDir, this.opts.config.skills.paths);
    await loadPlugins(projectDir, this.opts.config.plugins, this.registry, this.hooks, this.log);
    if (Object.keys(this.opts.config.mcpServers).length > 0) {
      const mcp = await connectMcpServers(this.opts.config.mcpServers, this.log);
      this.mcp = mcp.connections;
      if (mcp.tools.length) this.registry.registerAll(mcp.tools);
    }
    await this.hooks.emit("session:start", { sessionId: this.session.id, cwd: this.opts.cwd });

    // Approval policy is built from config (+ interactive ask handler).
    const approval = new ApprovalManager(
      {
        mode: this.opts.config.approval.mode,
        allow: [...this.opts.config.approval.allow],
        deny: [...this.opts.config.approval.deny],
        ask: this.opts.interactive ? this.askApproval.bind(this) : undefined,
      },
      { projectDir: findProjectDir(this.opts.cwd), log: this.log },
    );

    this.pool = new SubagentPool({ maxConcurrent: 4, log: this.log });
    const sandbox =
      this.opts.config.sandbox.mode === "docker"
        ? new DockerSandbox({ image: this.opts.config.sandbox.image, network: this.opts.config.sandbox.network })
        : new LocalSandbox();
    this.toolCtx = {
      cwd: this.opts.cwd,
      sandbox,
      approval,
      journal: this.journal,
      runId: "",
      session: { id: this.session.id, handle: this.session, log: this.sessionLog },
      config: this.opts.config,
      subagent: (spec) =>
        this.pool.run(this, {
          prompt: spec.prompt,
          modelRef: spec.model,
          maxSteps: spec.maxSteps,
          label: spec.label,
          signal: spec.signal,
        }),
      askUser: this.opts.askUser,
      setApprovalMode: (mode) => {
        this.opts.config.approval.mode = mode;
        approval.setMode(mode);
      },
    };
    this.ready = true;
  }

  skillSection(): string {
    return skillsPromptSection(this.skills);
  }

  /** Keep toolCtx.session in sync after /new or /sessions resume. */
  bindSession(): void {
    this.toolCtx.session = { id: this.session.id, handle: this.session, log: this.sessionLog };
  }

  toolCtx!: ToolContext;

  private async createSession(store: import("../store/sessions.ts").SessionStore): Promise<string> {
    const projectId = store.upsertProject(findProjectDir(this.opts.cwd));
    const id = newSessionId();
    store.createSession({ id, projectId });
    return id;
  }

  private async askApproval(req: ApprovalRequest): Promise<"yes" | "no" | "always-allow" | "never-allow"> {
    if (!this.opts.askTool) return "no";
    return (await this.opts.askTool(req)) ? "yes" : "no";
  }

  /** Begin a fresh run in this session; reconciles the previous in-flight run if any. */
  async beginRun(): Promise<string> {
    const runId = this.journal.createRun(this.session.id);
    this.toolCtx.runId = runId;
    return runId;
  }

  /** Reconcile unfinished steps of a previous interrupted run for this session. */
  async reconcilePreviousRuns(): Promise<string[]> {
    const notes: string[] = [];
    for (const r of this.journal.interruptedRunsForSession(this.session.id)) {
      const n = await reconcileUnfinishedSteps(this.journal, r.id);
      notes.push(...n);
    }
    return notes;
  }
}
