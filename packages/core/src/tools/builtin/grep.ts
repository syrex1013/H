import { z } from "zod";
import { stat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { HTool } from "../types.ts";
import { absPath, toolError, toolText } from "../types.ts";

const inputSchema = z.object({
  pattern: z.string().min(1).describe("Regular expression (Rust regex when rg is available, else JS regex)"),
  path: z.string().optional().describe("File or directory to search (default cwd)"),
  glob: z.string().optional().describe("Only search files matching this glob (e.g. *.ts)"),
  max: z.number().int().min(1).max(500).optional().describe("Max results (default 50)"),
});

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".h", ".pi", ".agents", "coverage"]);
const BINARY_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".ico", ".zip", ".gz", ".tar", ".pdf", ".woff", ".woff2", ".ttf", ".otf", ".so", ".dylib", ".node", ".wasm", ".db", ".sqlite"]);

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(join(dir, entry.name));
    } else if (entry.isFile()) {
      yield join(dir, entry.name);
    }
  }
}

async function jsGrep(root: string, regex: RegExp, max: number, glob?: string): Promise<string[]> {
  const results: string[] = [];
  const st = await stat(root);
  if (st.isFile()) {
    const text = await readFile(root, "utf8");
    for (const line of text.split("\n")) {
      if (regex.test(line)) results.push(`${root}:${line}`);
      if (results.length >= max) break;
    }
    return results;
  }
  let globRe: RegExp | undefined;
  if (glob) {
    globRe = new RegExp(`^${glob.replace(/[.+^{}()[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.*/)?").replace(/\*/g, "[^/]*").replace(/\?/g, ".")}$`);
  }
  for await (const file of walk(root)) {
    if (BINARY_EXT.has(file.slice(file.lastIndexOf(".")).toLowerCase())) continue;
    if (globRe && !globRe.test(file)) continue;
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (regex.test(line)) {
        results.push(`${file}:${line}`);
        if (results.length >= max) return results;
      }
    }
  }
  return results;
}

export const grepTool: HTool = {
  name: "grep",
  description: "Search file contents with a regular expression. Returns matches as path:line strings. Prefers ripgrep (rg) when installed.",
  category: "read",
  inputSchema,
  run: async (raw, ctx) => {
    const { pattern, path, glob, max = 50 } = raw as z.infer<typeof inputSchema>;
    const root = absPath(ctx, path ?? ".");
    const rg = Bun.which("rg");
    if (rg) {
      const args = ["--no-messages", "-m", String(max)];
      if (glob) args.push("-g", glob);
      args.push("--", pattern, root);
      const quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
      const res = await ctx.sandbox.run(`${rg} ${quoted} | head -c 200000`, { cwd: ctx.cwd, timeoutMs: 30_000, signal: ctx.signal });
      if (res.exitCode === 0 && res.stdout.trim()) return toolText(res.stdout.trimEnd());
      if (res.exitCode === 0) return toolText("(no matches)");
      if (res.exitCode === 1) return toolText("(no matches)");
      return toolError(`grep failed: rg exited ${res.exitCode}: ${res.stderr.trim() || "unknown error"}`);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "g");
    } catch (err) {
      return toolError(`grep failed: invalid pattern: ${(err as Error).message}`);
    }
    try {
      const matches = await jsGrep(root, regex, max, glob);
      return toolText(matches.length ? matches.join("\n") : "(no matches)");
    } catch (err) {
      return toolError(`grep failed: ${(err as Error).message}`);
    }
  },
};
