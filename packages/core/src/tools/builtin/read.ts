import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import type { HTool } from "../types.ts";
import { absPath, toolError, toolText } from "../types.ts";

const MAX_BYTES = 256 * 1024; // per-read cap before paging
const LINE_BYTES = 1024; // per-line cap

const inputSchema = z.object({
  path: z.string().min(1).optional().describe("File path, absolute or relative to the working directory"),
  file_path: z.string().min(1).optional().describe("Claude Code alias for path"),
  offset: z.number().int().min(1).optional().describe("1-based line to start from"),
  limit: z.number().int().min(1).max(2000).optional().describe("Max lines to read (default 1000)"),
});

export const readTool: HTool = {
  name: "read",
  description:
    "Read a text file from the local filesystem. Use offset/limit to page large files. Do not read binary files (return use the ls or grep tool for searching).",
  category: "read",
  inputSchema,
  run: async (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    const path = input.path ?? input.file_path;
    if (!path) return toolError("read requires path or file_path");
    const { offset = 1, limit = 1000 } = input;
    const p = absPath(ctx, path);
    const { isSecretPath } = await import("../../privacy/index.ts");
    if (isSecretPath(p) && !ctx.config.approval.allow.includes(`read:${p}`) && !ctx.config.approval.allow.includes("read:.env")) {
      return toolError(`read denied: ${p} looks like a secrets file (allow with approval.allow "read:.env")`);
    }
    let text: string;
    try {
      const s = await stat(p);
      if (s.isDirectory()) return toolError(`read failed: ${p} is a directory`);
      if (s.size > MAX_BYTES * 4) return toolError(`read failed: ${p} is ${(s.size / 1024 / 1024).toFixed(1)}MB; use offset/limit or the grep tool`);
      text = await readFile(p, "utf8");
    } catch (err) {
      return toolError(`read failed: ${(err as NodeJS.ErrnoException).message}`);
    }
    if (text.includes("\0")) return toolError(`read failed: ${p} appears to be binary`);
    const lines = text.split("\n");
    if (offset > lines.length) return toolText(`(no content: file has ${lines.length} lines)`);
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    const body = selected.map((l, i) => {
      const line = l.length > LINE_BYTES ? `${l.slice(0, LINE_BYTES)}…` : l;
      return `${String(offset + i).padStart(6)}\t${line}`;
    });
    const next = offset + limit;
    const more = next <= lines.length ? `\n(ends at line ${offset - 1 + limit} of ${lines.length})` : "";
    return toolText(body.join("\n") + more, { path: p, lines: selected.length, totalLines: lines.length });
  },
};
