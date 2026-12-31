import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { McpServerConfig } from "../config/schema.ts";
import type { HTool } from "../tools/types.ts";
import { toolError, toolText } from "../tools/types.ts";
import type { Logger } from "../logging.ts";

export interface McpConnection {
  name: string;
  client: Client;
  close(): Promise<void>;
}

function namespaced(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** Connect configured MCP servers and expose their tools as `mcp__<server>__<tool>`. */
export async function connectMcpServers(
  servers: Record<string, McpServerConfig>,
  log?: Logger,
): Promise<{ connections: McpConnection[]; tools: HTool[] }> {
  const connections: McpConnection[] = [];
  const tools: HTool[] = [];
  for (const [name, cfg] of Object.entries(servers)) {
    try {
      const client = new Client({ name: "h", version: "0.1.0" });
      if (cfg.url) {
        await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url)));
      } else if (cfg.command) {
        await client.connect(
          new StdioClientTransport({
            command: cfg.command,
            args: cfg.args ?? [],
            env: cfg.env,
            cwd: cfg.cwd,
          }),
        );
      } else {
        log?.warn(`mcp server ${name} has neither command nor url`);
        continue;
      }
      connections.push({ name, client, close: () => client.close() });
      const listed = await client.listTools();
      for (const t of listed.tools) {
        const toolName = namespaced(name, t.name);
        tools.push({
          name: toolName,
          description: t.description ?? `MCP tool ${t.name} from ${name}`,
          category: t.annotations?.readOnlyHint ? "read" : "write",
          inputSchema: z.record(z.string(), z.unknown()),
          run: async (raw, ctx) => {
            try {
              const result = await client.callTool({ name: t.name, arguments: (raw ?? {}) as Record<string, unknown> }, undefined, { signal: ctx.signal });
              const blocks = Array.isArray(result.content) ? result.content : [];
              const text = blocks
                .map((c) => (c && typeof c === "object" && "type" in c && c.type === "text" && "text" in c ? String(c.text) : JSON.stringify(c)))
                .join("\n");
              return result.isError ? toolError(text || "mcp tool error") : toolText(text || "(empty mcp result)");
            } catch (err) {
              return toolError(`mcp ${toolName} failed: ${(err as Error).message}`);
            }
          },
        });
      }
    } catch (err) {
      log?.warn(`mcp connect failed: ${name}`, { error: String(err) });
    }
  }
  return { connections, tools };
}
