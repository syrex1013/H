import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileDigest, recordFileChange } from "../../journal/files.ts";
import type { HTool } from "../types.ts";
import { absPath, dirName, toolError, toolText } from "../types.ts";

const inputSchema = z.object({
  path: z.string().min(1).optional(),
  file_path: z.string().min(1).optional(),
  content: z.string(),
});

export const writeTool: HTool = {
  name: "write",
  description: "Write (or overwrite) a file with the given content. Creates parent directories as needed.",
  category: "write",
  inputSchema,
  run: async (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    const path = input.path ?? input.file_path;
    if (!path) return toolError("write requires path or file_path");
    const { content } = input;
    const p = absPath(ctx, path);
    const journal = ctx.journal;
    const prior = await readFile(p, "utf8").catch(() => undefined);
    const undo = prior === undefined ? { kind: "file_delete", path: p } : { kind: "file_write", path: p, prior };
    const bytes = Buffer.byteLength(content, "utf8");
    const digest = fileDigest(content);
    const lines = content.split("\n").length;
    const step = journal.beginStep(ctx.runId, ctx.session.id, {
      kind: "write_file",
      idemKey: `write:${p}:${digest}`,
      payload: { path: p, bytes, content },
    });
    try {
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, content, "utf8");
    } catch (err) {
      journal.failStep(step.id, (err as Error).message);
      return toolError(`write failed: ${(err as NodeJS.ErrnoException).message}`);
    }
    journal.completeStep(step.id, { wroteBytes: bytes }, undo);
    await recordFileChange(ctx, step, p, digest);
    return toolText(`wrote ${p} (${bytes} bytes, ${lines} lines)`, { path: p, bytes });
  },
};
