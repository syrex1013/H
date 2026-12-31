import { z } from "zod";
import { readFile, writeFile } from "node:fs/promises";
import { fileDigest, recordFileChange } from "../../journal/files.ts";
import type { HTool } from "../types.ts";
import { absPath, toolError, toolText } from "../types.ts";

interface NbCell {
  id?: string;
  cell_type?: string;
  source?: string | string[];
}

interface Notebook {
  cells: NbCell[];
}

function cellText(cell: NbCell): string {
  return Array.isArray(cell.source) ? cell.source.join("") : (cell.source ?? "");
}

export const notebookEditTool: HTool = {
  name: "notebookedit",
  description: "Replace, insert, or delete a Jupyter notebook cell by index or cell id.",
  category: "write",
  inputSchema: z.object({
    notebook_path: z.string().optional(),
    path: z.string().optional(),
    cell_idx: z.number().int().min(0).optional(),
    cell_id: z.string().optional(),
    new_source: z.string().optional(),
    cell_type: z.enum(["code", "markdown"]).optional(),
    edit_mode: z.enum(["replace", "insert", "delete"]).optional(),
  }),
  run: async (raw, ctx) => {
    const input = raw as {
      notebook_path?: string;
      path?: string;
      cell_idx?: number;
      cell_id?: string;
      new_source?: string;
      cell_type?: "code" | "markdown";
      edit_mode?: "replace" | "insert" | "delete";
    };
    const path = input.notebook_path ?? input.path;
    if (!path) return toolError("notebookedit requires notebook_path");
    const p = absPath(ctx, path);
    let nb: Notebook;
    try {
      nb = JSON.parse(await readFile(p, "utf8")) as Notebook;
    } catch (err) {
      return toolError(`notebookedit failed: ${(err as Error).message}`);
    }
    if (!Array.isArray(nb.cells)) return toolError("notebookedit: not a notebook");
    const mode = input.edit_mode ?? "replace";
    let idx = input.cell_idx ?? (input.cell_id ? nb.cells.findIndex((c) => c.id === input.cell_id) : 0);
    if (idx < 0) return toolError(`notebookedit: cell not found`);
    const before = JSON.stringify(nb);
    if (mode === "delete") {
      if (!nb.cells[idx]) return toolError("notebookedit: cell index out of range");
      nb.cells.splice(idx, 1);
    } else if (mode === "insert") {
      nb.cells.splice(idx, 0, {
        cell_type: input.cell_type ?? "code",
        source: input.new_source ?? "",
        id: `c${Date.now().toString(36)}`,
      });
    } else {
      const cell = nb.cells[idx];
      if (!cell) return toolError("notebookedit: cell index out of range");
      if (input.new_source !== undefined) cell.source = input.new_source;
      if (input.cell_type) cell.cell_type = input.cell_type;
    }
    const after = `${JSON.stringify(nb, null, 2)}\n`;
    const step = ctx.journal.beginStep(ctx.runId, ctx.session.id, {
      kind: "notebook_edit",
      idemKey: `nb:${p}:${mode}:${idx}:${input.new_source ?? ""}`,
      payload: { path: p, mode, idx },
    });
    try {
      await writeFile(p, after, "utf8");
    } catch (err) {
      ctx.journal.failStep(step.id, (err as Error).message);
      return toolError(`notebookedit failed: ${(err as Error).message}`);
    }
    ctx.journal.completeStep(step.id, { cells: nb.cells.length }, { kind: "file_write", path: p, prior: before });
    await recordFileChange(ctx, step, p, fileDigest(after));
    return toolText(`notebook ${mode} cell ${idx} in ${p} (${nb.cells.length} cells)`);
  },
};
