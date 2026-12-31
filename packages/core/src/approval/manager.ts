import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createLogger, type Logger } from "../logging.ts";

export type ApprovalVerdict = "allow" | "deny" | "ask";

export interface ApprovalRequest {
  tool: string;
  /** Validated arguments for the interactive approval preview. */
  input?: unknown;
  /** Human-readable one-line description of the operation. */
  title: string;
  /** Normalized command prefix for bash-like tools, undefined otherwise. */
  command?: string;
  /** Only set for the harness's automatic check between goal attempts. */
  goalCheck?: boolean;
}

export interface ApprovalDecision {
  verdict: ApprovalVerdict;
  /** For ask verdicts: reason shown to the model. */
  reason?: string;
}

export type AskHandler = (req: ApprovalRequest) => Promise<"yes" | "no" | "always-allow" | "never-allow">;

export interface ApprovalPolicy {
  mode: "plan" | "default" | "acceptEdits" | "yolo";
  allow: string[];
  deny: string[];
  /** Called when a decision requires the user. */
  ask?: AskHandler;
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "todo",
  "skill",
  "askuserquestion",
  "enterplanmode",
  "exitplanmode",
  "bashoutput",
]);
const EDIT_TOOLS = new Set(["write", "edit", "notebookedit"]);

const NAME_ALIASES: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  Bash: "bash",
  Grep: "grep",
  Glob: "glob",
  LS: "ls",
  TodoWrite: "todo",
  Agent: "task",
  Task: "task",
  Skill: "skill",
  WebFetch: "webfetch",
  WebSearch: "websearch",
  AskUserQuestion: "askuserquestion",
  EnterPlanMode: "enterplanmode",
  ExitPlanMode: "exitplanmode",
  NotebookEdit: "notebookedit",
  BashOutput: "bashoutput",
  KillShell: "killshell",
};

export function canonicalToolName(name: string): string {
  return NAME_ALIASES[name] ?? name;
}

/**
 * Central approval manager. Resolution order:
 * 1. explicit session-level revocation ("never-allow"),
 * 2. config/session allowlist,
 * 3. config deny list,
 * 4. policy mode: plan => read-only only; default => mutating tools ask; yolo => allow.
 * Allow/deny entries: tool names (`read`) or `tool:prefix` command patterns (`bash:git status`).
 */
export class ApprovalManager {
  private log: Logger;
  private sessionAllow = new Set<string>();
  private sessionDeny = new Set<string>();
  private projectAllowFile?: string;

  constructor(
    private policy: ApprovalPolicy,
    opts: { projectDir?: string; log?: Logger } = {},
  ) {
    this.log = opts.log ?? createLogger("approval");
    if (opts.projectDir) {
      this.projectAllowFile = join(opts.projectDir, ".h", "approvals.json");
      this.loadProjectApprovals();
    }
  }

  /** Switch the active approval mode at runtime (e.g. from the TUI). */
  setMode(mode: "plan" | "default" | "acceptEdits" | "yolo"): void {
    this.policy.mode = mode;
  }

  private loadProjectAllow(): string[] {
    if (!this.projectAllowFile || !existsSync(this.projectAllowFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.projectAllowFile, "utf8"));
      return Array.isArray(parsed.allow) ? parsed.allow : [];
    } catch {
      return [];
    }
  }

  private loadProjectApprovals(): void {
    for (const entry of this.loadProjectAllow()) this.sessionAllow.add(entry);
  }

  private persistProjectAllow(readonly: string[]): void {
    if (!this.projectAllowFile) return;
    try {
      mkdirSync(dirname(this.projectAllowFile), { recursive: true });
      writeFileSync(this.projectAllowFile, `${JSON.stringify({ allow: readonly }, null, 2)}\n`, "utf8");
    } catch (err) {
      this.log.warn("failed to persist project approvals", { error: String(err) });
    }
  }

  async decide(req: ApprovalRequest): Promise<ApprovalDecision> {
    if (this.policy.mode === "yolo") return { verdict: "allow" };
    const tool = canonicalToolName(req.tool);
    if (READ_ONLY_TOOLS.has(tool)) return { verdict: "allow" };
    if (this.policy.mode === "plan") return { verdict: "deny", reason: "plan mode: only read-only tools are permitted" };
    if (this.policy.mode === "acceptEdits" && EDIT_TOOLS.has(tool)) return { verdict: "allow" };
    if (this.policy.deny.includes(tool)) return { verdict: "deny", reason: `tool ${tool} is denied by config` };
    for (const entry of this.policy.deny) {
      if (entry.startsWith(`${tool}:`)) {
        const prefix = entry.slice(tool.length + 1);
        if (req.command?.startsWith(prefix)) return { verdict: "deny", reason: `command prefix "${prefix}" is denied` };
      }
    }
    if (this.policy.allow.includes(tool)) return { verdict: "allow" };
    for (const entry of this.policy.allow) {
      if (entry.startsWith(`${tool}:`)) {
        const prefix = entry.slice(tool.length + 1);
        if (req.command?.startsWith(prefix)) return { verdict: "allow" };
      }
    }
    if (this.sessionAllow.has(`${tool}:${req.command ?? ""}`) || this.sessionAllow.has(tool)) return { verdict: "allow" };
    if (this.sessionDeny.has(`${tool}:${req.command ?? ""}`) || this.sessionDeny.has(tool)) {
      return { verdict: "deny", reason: "user previously denied this tool/pattern in this session" };
    }
    if (!this.policy.ask) {
      return { verdict: "deny", reason: `approval required for ${tool} but running headless (use --yolo or allow in config)` };
    }
    const answer = await this.policy.ask(req);
    if (answer === "yes") return { verdict: "allow" };
    if (answer === "no") {
      this.sessionDeny.add(req.command ? `${tool}:${req.command}` : tool);
      return { verdict: "deny", reason: "denied by user" };
    }
    if (answer === "always-allow") {
      const key = req.command ? `${tool}:${req.command}` : tool;
      this.sessionAllow.add(key);
      this.persistProjectAllow([...this.loadProjectAllow(), key]);
      return { verdict: "allow" };
    }
    this.sessionDeny.add(tool);
    this.persistProjectAllow([]);
    return { verdict: "deny", reason: "tool permanently denied for this session" };
  }

  get snapshot() {
    return {
      mode: this.policy.mode,
      allow: [...this.policy.allow, ...this.sessionAllow],
      deny: [...this.policy.deny, ...this.sessionDeny],
    };
  }
}
