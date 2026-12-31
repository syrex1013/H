import { z } from "zod";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";
import { getBackgroundShell } from "./bash.ts";

export const bashOutputTool: HTool = {
  name: "bashoutput",
  description: "Read new output from a background shell started with bash run_in_background.",
  category: "read",
  inputSchema: z.object({
    shell_id: z.string().optional(),
    bash_id: z.string().optional().describe("Claude Code alias for shell_id"),
  }),
  run: (raw) => {
    const input = raw as { shell_id?: string; bash_id?: string };
    const id = input.shell_id ?? input.bash_id;
    if (!id) return toolError("bashoutput requires shell_id");
    const shell = getBackgroundShell(id);
    if (!shell) return toolError(`unknown shell ${id}`);
    const status = shell.done ? `exited ${shell.exitCode}` : "running";
    return toolText(`${status}\n${shell.output || "(no output yet)"}`, { done: shell.done, exitCode: shell.exitCode });
  },
};

export const killShellTool: HTool = {
  name: "killshell",
  description: "Kill a background shell by id.",
  category: "bash",
  inputSchema: z.object({
    shell_id: z.string().optional(),
    bash_id: z.string().optional(),
  }),
  run: (raw) => {
    const input = raw as { shell_id?: string; bash_id?: string };
    const id = input.shell_id ?? input.bash_id;
    if (!id) return toolError("killshell requires shell_id");
    const shell = getBackgroundShell(id);
    if (!shell) return toolError(`unknown shell ${id}`);
    try {
      shell.proc.kill(9);
    } catch {
      // already exited
    }
    shell.done = true;
    return toolText(`killed ${id}`);
  },
};
