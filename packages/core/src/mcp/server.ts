import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { HarnessContext } from "../harness/context.ts";
import { runAgentTurn } from "../agent/index.ts";

/** Expose this harness as an MCP server over stdio (`h serve --mcp`). */
export async function serveMcp(ctx: HarnessContext): Promise<void> {
  await ctx.init();
  const server = new McpServer({ name: "h", version: "0.1.0" });
  server.registerTool(
    "h_run",
    {
      description: "Run one H agent turn in the current project",
      inputSchema: { prompt: z.string(), model: z.string().optional() },
    },
    async ({ prompt, model }) => {
      const result = await runAgentTurn(ctx, { prompt, modelRef: model });
      return { content: [{ type: "text", text: result.text || "(no text)" }] };
    },
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
