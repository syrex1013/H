import type { z } from "zod";
import { resolve, isAbsolute, dirname } from "node:path";
import type { Sandbox } from "../sandbox/local.ts";
import type { ApprovalManager } from "../approval/manager.ts";
import type { ExecutionJournal } from "../journal/journal.ts";
import type { SessionHandle } from "../session/store.ts";
import type { SessionLog } from "../session/store.ts";
import type { Config } from "../config/schema.ts";

export interface ToolResult {
  content: string;
  isError?: boolean;
  meta?: Record<string, unknown>;
}

export interface ToolContext {
  /** Absolute directory tools operate in. */
  cwd: string;
  signal?: AbortSignal;
  sandbox: Sandbox;
  approval: ApprovalManager;
  journal: ExecutionJournal;
  runId: string;
  session: { id: string; handle: SessionHandle; log: SessionLog };
  config: Config;
  /** Spawn a child agent (task tool). Absent on child contexts so tasks cannot nest unbounded. */
  subagent?: (spec: { prompt: string; model?: string; maxSteps?: number; label?: string; signal?: AbortSignal }) => Promise<{ sessionId: string; text: string; label?: string }>;
  askUser?: (req: { question: string; options?: string[] }) => Promise<string>;
  setApprovalMode?: (mode: "plan" | "default" | "acceptEdits" | "yolo") => void;
}

export interface HTool {
  name: string;
  description: string;
  inputSchema: z.ZodType<unknown>;
  category: "read" | "write" | "bash" | "meta";
  run: (input: unknown, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
  usage?: string;
}

export function toolError(message: string): ToolResult {
  return { content: message, isError: true };
}

export function toolText(content: string, meta?: Record<string, unknown>): ToolResult {
  return { content, meta };
}

export function absPath(ctx: { cwd: string }, p: string): string {
  if (isAbsolute(p)) return resolve(p);
  return resolve(ctx.cwd, p);
}

export function dirName(p: string): string {
  return dirname(p);
}

export function isAbs(p: string): boolean {
  return isAbsolute(p);
}
