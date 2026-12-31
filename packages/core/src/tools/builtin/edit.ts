import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname as dirN } from "node:path";
import { fileDigest, recordFileChange } from "../../journal/files.ts";
import type { HTool } from "../types.ts";
import { absPath, toolError, toolText } from "../types.ts";

const inputSchema = z.object({
  path: z.string().min(1).optional(),
  file_path: z.string().min(1).optional(),
  oldString: z.string().min(1).optional().describe("Exact text to replace; must occur exactly `count` times (default 1)"),
  old_string: z.string().min(1).optional(),
  newString: z.string().optional(),
  new_string: z.string().optional(),
  count: z.number().int().min(1).optional().describe("How many occurrences to replace (default 1)"),
  replace_all: z.boolean().optional().describe("Replace every occurrence"),
});

function diffPreview(before: string, after: string, maxLines = 12): string {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const out: string[] = [];
  // Longest-common-prefix trim to show local context
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) start++;
  let endB = beforeLines.length;
  let endA = afterLines.length;
  while (endB > start && endA > start && beforeLines[endB - 1] === afterLines[endA - 1]) {
    endB--;
    endA--;
  }
  for (let i = start; i < endB; i++) out.push(`-${beforeLines[i]}`);
  for (let i = start; i < endA; i++) out.push(`+${afterLines[i]}`);
  const shown = out.slice(0, maxLines);
  if (out.length > maxLines) shown.push(`… (${out.length - maxLines} more changed lines)`);
  return shown.join("\n");
}

export const editTool: HTool = {
  name: "edit",
  description:
    "Replace exact text in a file. `oldString` must match exactly `count` times (default 1) or the edit fails. Provide `newString` (may be empty to delete).",
  category: "write",
  inputSchema,
  run: async (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    const path = input.path ?? input.file_path;
    const oldString = input.oldString ?? input.old_string;
    const newString = input.newString ?? input.new_string;
    if (!path || oldString === undefined || newString === undefined) {
      return toolError("edit requires path/file_path, old_string, and new_string");
    }
    const p = absPath(ctx, path);
    let before: string;
    try {
      before = await readFile(p, "utf8");
    } catch (err) {
      return toolError(`edit failed: ${(err as NodeJS.ErrnoException).message}`);
    }
    const occurrences = before.split(oldString).length - 1;
    const count = input.replace_all ? occurrences : (input.count ?? 1);
    if (occurrences === 0) return toolError(`edit failed: oldString not found in ${p}`);
    if (occurrences < count) return toolError(`edit failed: oldString occurs ${occurrences} time(s), need ${count}`);
    let after = "";
    {
      const parts = before.split(oldString);
      for (let i = 0; i < parts.length; i++) {
        after += parts[i];
        if (i < parts.length - 1) after += i < count ? newString : oldString;
      }
    }
    if (after === before) return toolText(`edit produced no change: ${p}`);
    const bytes = Buffer.byteLength(after, "utf8");
    const step = ctx.journal.beginStep(ctx.runId, ctx.session.id, {
      kind: "edit_file",
      idemKey: `edit:${p}:${oldString}:${newString}:${count}`,
      payload: { path: p, bytes, oldString, newString, count },
    });
    try {
      await mkdir(dirN(p), { recursive: true });
      await writeFile(p, after, "utf8");
    } catch (err) {
      ctx.journal.failStep(step.id, (err as Error).message);
      return toolError(`edit failed: ${(err as NodeJS.ErrnoException).message}`);
    }
    ctx.journal.completeStep(step.id, { wroteBytes: bytes }, { kind: "file_write", path: p, prior: before });
    await recordFileChange(ctx, step, p, fileDigest(after));
    return toolText(`edited ${p} (${count} occurrence${count === 1 ? "" : "s"} replaced)\n${diffPreview(before, after)}`, { path: p });
  },
};
