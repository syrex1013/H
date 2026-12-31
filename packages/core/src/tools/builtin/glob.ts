import { z } from "zod";
import { readdir } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { existsSync } from "node:fs";
import type { HTool } from "../types.ts";
import { absPath, toolError, toolText } from "../types.ts";

const inputSchema = z.object({
  pattern: z.string().describe("Glob pattern, e.g. **/*.ts or src/*.json"),
  path: z.string().optional().describe("Root directory (default cwd)"),
  target_directory: z.string().optional(),
});

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", ".h", ".pi", ".agents"]);

export const globTool: HTool = {
  name: "glob",
  description: "Find files matching a glob pattern. Returns absolute paths, most recently modified first.",
  category: "read",
  inputSchema,
  run: async (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    const { pattern } = input;
    const root = absPath(ctx, input.path ?? input.target_directory ?? ".");
    if (!existsSync(root)) return toolError(`glob failed: ${root} does not exist`);
    const glob = new Bun.Glob(pattern);
    const found: { path: string; mtime: number }[] = [];
    for await (const rel of glob.scan({ cwd: root, dot: false, onlyFiles: true })) {
      if (rel.split("/").some((seg) => SKIP_DIRS.has(seg))) continue;
      const abs = join(root, rel);
      try {
        const s = await stat(abs);
        found.push({ path: abs, mtime: s.mtimeMs });
      } catch {
        found.push({ path: abs, mtime: 0 });
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    const MAX = 200;
    const lines = found.slice(0, MAX).map((f) => f.path);
    const suffix = found.length > MAX ? `\n… ${found.length - MAX} more files` : "";
    return toolText(lines.length ? lines.join("\n") + suffix : "(no matches)", { count: found.length });
  },
};

const lsInputSchema = z.object({
  path: z.string().optional().describe("Directory to list (default cwd)"),
  all: z.boolean().optional().describe("Include dotfiles"),
});

export const lsTool: HTool = {
  name: "ls",
  description: "List a directory's entries with type/size info. Non-recursive.",
  category: "read",
  inputSchema: lsInputSchema,
  run: async (raw, ctx) => {
    const { path, all = false } = raw as z.infer<typeof lsInputSchema>;
    const dir = absPath(ctx, path ?? ".");
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      return toolError(`ls failed: ${(err as NodeJS.ErrnoException).message}`);
    }
    const visible = entries.filter((e) => all || !e.name.startsWith("."));
    const rows = await Promise.all(
      visible.map(async (e) => {
        const full = join(dir, e.name);
        if (e.isDirectory()) return `${e.name}/`;
        if (e.isSymbolicLink()) return `${e.name} -> ?`;
        try {
          const s = await stat(full);
          return `${e.name} (${s.size}b)`;
        } catch {
          return e.name;
        }
      }),
    );
    rows.sort();
    return toolText(rows.length ? rows.join("\n") : "(empty directory)");
  },
};
