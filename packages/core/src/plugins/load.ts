import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { HTool } from "../tools/types.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { HookRegistry } from "../hooks/registry.ts";
import type { Logger } from "../logging.ts";

export interface PluginApi {
  registerTool(tool: HTool): void;
  on(event: string, fn: (payload: Record<string, unknown>) => Promise<void> | void): void;
}

export interface PluginModule {
  activate?(api: PluginApi): Promise<void> | void;
}

/** Load plugin modules listed in config or dropped into `.h/plugins`. */
export async function loadPlugins(
  cwd: string,
  paths: string[],
  registry: ToolRegistry,
  hooks: HookRegistry,
  log?: Logger,
): Promise<number> {
  const files = [...paths];
  const dir = join(cwd, ".h", "plugins");
  if (existsSync(dir)) {
    const { readdirSync } = await import("node:fs");
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".ts") || name.endsWith(".js")) files.push(join(dir, name));
    }
  }
  let n = 0;
  const api: PluginApi = {
    registerTool: (tool) => registry.register(tool),
    on: (event, fn) => hooks.on(event, fn),
  };
  for (const p of files) {
    const abs = isAbsolute(p) ? p : join(cwd, p);
    try {
      const mod = (await import(abs)) as PluginModule & { default?: PluginModule };
      const plugin = mod.activate ? mod : mod.default;
      await plugin?.activate?.(api);
      n += 1;
    } catch (err) {
      log?.warn(`plugin load failed: ${abs}`, { error: String(err) });
    }
  }
  return n;
}
