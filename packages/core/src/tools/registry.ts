import { tool as aiTool, type Tool as AiTool, type ToolSet } from "ai";
import { z, type ZodType } from "zod";
import type { HTool, ToolContext } from "./types.ts";
import { canonicalToolName } from "../approval/manager.ts";

export class ToolRegistry {
  private tools = new Map<string, HTool>();

  register(tool: HTool): void {
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: HTool[]): void {
    for (const t of tools) this.register(t);
  }

  get(name: string): HTool | undefined {
    return this.tools.get(name) ?? this.tools.get(canonicalToolName(name));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Convert to AI SDK ToolSet, wiring approval/journal/sandbox into execute. */
  toAiTools(ctx: ToolContext): ToolSet {
    const out: ToolSet = {};
    for (const [name, tool] of this.tools) {
      const wrapped = aiTool({
        description: tool.description,
        inputSchema: tool.inputSchema as ZodType<unknown>,
        execute: async (input: unknown, { abortSignal }) => {
          abortSignal?.throwIfAborted();
          if (tool.category !== "read") {
            const command =
              canonicalToolName(tool.name) === "bash" ? (input as { command?: string })?.command : undefined;
            const decision = await ctx.approval.decide({
              tool: tool.name,
              input,
              title: command ? `${tool.name}: ${command}` : tool.description,
              command,
            });
            if (decision.verdict !== "allow") {
              const reason = decision.reason ?? "denied";
              return { content: `tool execution denied: ${reason}`, isError: true, meta: { denied: true } };
            }
          }
          abortSignal?.throwIfAborted();
          return capToolResult(await tool.run(input, abortSignal ? { ...ctx, signal: abortSignal } : ctx), ctx);
        },
      }) as AiTool;
      out[name] = wrapped;
    }
    return out;
  }
}

function capToolResult(result: Awaited<ReturnType<HTool["run"]>>, ctx: ToolContext): typeof result {
  const cap = Math.max(80, ctx.config.contextos.toolResultSoftCapTokens * 4);
  if (result.content.length <= cap) return result;
  return {
    ...result,
    content: `${result.content.slice(0, cap)}\n…[truncated ${result.content.length} chars; re-read with offset/limit]`,
  };
}

export type { HTool, ToolContext } from "./types.ts";
export { z as zod } from "zod";
