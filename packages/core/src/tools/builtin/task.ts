import { z } from "zod";
import type { HTool, ToolContext, ToolResult } from "../types.ts";
import { toolError, toolText } from "../types.ts";

const inputSchema = z.looseObject({
  prompt: z.string().min(1).describe("Complete, self-contained prompt for the child agent"),
  model: z.string().optional().describe("Model ref override (provider/id). Defaults to the session model"),
  maxSteps: z.number().int().min(1).max(128).optional().describe("Step cap for the child run"),
  label: z.string().optional().describe("Short label shown in progress relay"),
});

export const taskTool: HTool = {
  name: "task",
  description:
    "Delegate a self-contained task to a child agent running in its own session. Use for independent sub-problems (investigation, bulk edits, test authoring). Children run with a concurrency cap; results arrive as the final assistant text.",
  category: "meta",
  inputSchema,
  run: async (raw, ctx: ToolContext): Promise<ToolResult> => {
    if (!ctx.subagent) return toolError("task tool unavailable: no subagent pool configured");
    const { prompt, model, maxSteps, label } = raw as z.infer<typeof inputSchema>;
    try {
      const result = await ctx.subagent({ prompt, model, maxSteps, label, signal: ctx.signal });
      const head = result.text.length > 8000 ? `${result.text.slice(0, 8000)}\n…[truncated]` : result.text;
      return toolText(head || "(child produced no text)", { session_id: result.sessionId, label: result.label });
    } catch (err) {
      return toolError(`task failed: ${(err as Error).message}`);
    }
  },
};
