import { z } from "zod";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";

const inputSchema = z.object({
  command: z.string().min(1).describe("Shell command run via bash -c"),
  cwd: z.string().optional().describe("Working directory (absolute or relative to tool cwd)"),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional().describe("Hard timeout (default from config)"),
  timeout: z.number().int().min(1000).optional().describe("Claude Code alias for timeoutMs"),
  stdin: z.string().optional(),
  run_in_background: z.boolean().optional().describe("Start the command in the background and return a shell id"),
  description: z.string().optional(),
});

interface BgShell {
  id: string;
  command: string;
  proc: ReturnType<typeof Bun.spawn>;
  output: string;
  done: boolean;
  exitCode: number | null;
}

const shells = new Map<string, BgShell>();

export function getBackgroundShell(id: string): BgShell | undefined {
  return shells.get(id);
}

export function listBackgroundShells(): BgShell[] {
  return [...shells.values()];
}

const MAX_OUTPUT = 30_000; // chars returned to the model
const HEAD = 14_000;
const TAIL = 14_000;

function clip(out: string): string {
  if (out.length <= MAX_OUTPUT) return out;
  return `${out.slice(0, HEAD)}\n…[${out.length - HEAD - TAIL} chars omitted]…\n${out.slice(-TAIL)}`;
}

export const bashTool: HTool = {
  name: "bash",
  description:
    "Run a shell command via bash -c in the sandbox. Captures stdout/stderr and the exit code. Prefer specialized tools (read/grep/glob/edit) when they fit the task.",
  category: "bash",
  inputSchema,
  run: async (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    const { command, cwd, stdin } = input;
    const timeoutMs = input.timeoutMs ?? input.timeout;
    const workdir = cwd ? (cwd.startsWith("/") ? cwd : `${ctx.cwd}/${cwd}`) : ctx.cwd;
    if (input.run_in_background) {
      const id = `sh_${Math.random().toString(36).slice(2, 10)}`;
      const proc = Bun.spawn(["bash", "-c", command], {
        cwd: workdir,
        stdout: "pipe",
        stderr: "pipe",
        stdin: stdin !== undefined ? "pipe" : "ignore",
      });
      const shell: BgShell = { id, command, proc, output: "", done: false, exitCode: null };
      shells.set(id, shell);
      const pump = async (stream: ReadableStream<Uint8Array> | null) => {
        if (!stream) return;
        const dec = new TextDecoder();
        for await (const chunk of stream as AsyncIterable<Uint8Array>) {
          shell.output += dec.decode(chunk, { stream: true });
          if (shell.output.length > 200_000) shell.output = shell.output.slice(-200_000);
        }
      };
      void Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>), pump(proc.stderr as ReadableStream<Uint8Array>)]).then(async () => {
        shell.exitCode = await proc.exited;
        shell.done = true;
      });
      return toolText(`started background shell ${id}\ncommand: ${command}`, { shell_id: id });
    }
    const timeout = Math.min(timeoutMs ?? ctx.config.sandbox.bashTimeoutMs, 3_600_000);
    const started = Date.now();
    let result;
    try {
      result = await ctx.sandbox.run(command, { cwd: workdir, timeoutMs: timeout, stdin, signal: ctx.signal });
    } catch (err) {
      return toolError(`bash failed to start: ${(err as Error).message}`);
    }
    const elapsed = Date.now() - started;
    const timedOutNote = result.timedOut ? ` (timed out after ${timeout}ms, killed)` : "";
    const header = `exit ${result.exitCode}${timedOutNote} · ${elapsed}ms`;
    const body = [result.stdout, result.stderr ? `stderr:\n${result.stderr}` : ""].filter(Boolean).join("\n");
    const out = `${header}${body ? `\n${clip(body)}` : "\n(no output)"}`;
    return result.exitCode === 0 && !result.timedOut ? toolText(out, { exitCode: 0 }) : toolError(out);
  },
};
