import { unlink, writeFile } from "node:fs/promises";
import type { ExecutionJournal, JournalStepRow } from "../journal/journal.ts";

export interface UndoResult {
  reverted: string[];
}

/** Revert the latest completed mutating file steps for a session (newest first). */
export async function undoLast(journal: ExecutionJournal, sessionId: string, limit = 20): Promise<UndoResult> {
  const steps = journal.undoableSteps(sessionId, limit);
  const reverted: string[] = [];
  for (const step of steps) {
    const note = await applyUndo(step);
    if (note) reverted.push(note);
  }
  return { reverted };
}

async function applyUndo(step: JournalStepRow): Promise<string | undefined> {
  if (!step.undo_json) return undefined;
  let undo: { kind?: string; path?: string; prior?: string };
  try {
    undo = JSON.parse(step.undo_json);
  } catch {
    return undefined;
  }
  if (!undo.path) return undefined;
  if (undo.kind === "file_delete") {
    await unlink(undo.path).catch(() => undefined);
    return `deleted ${undo.path}`;
  }
  if ((undo.kind === "file_write" || undo.kind === "edit_file") && typeof undo.prior === "string") {
    await writeFile(undo.path, undo.prior, "utf8");
    return `restored ${undo.path}`;
  }
  return undefined;
}
