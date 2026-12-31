import { readFile, writeFile } from "node:fs/promises";
import type { ExecutionJournal } from "./journal.ts";

function applyEdit(content: string, oldString: string, newString: string, count: number): string | undefined {
  const parts = content.split(oldString);
  if (parts.length - 1 < count) return undefined;
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    out += parts[i];
    if (i < parts.length - 1) out += i < count ? newString : oldString;
  }
  return out;
}

/**
 * Resume after crash (plan §5.4): steps that were in-flight when the process
 * died are reconciled to their intended effect. Mutating tools store the full
 * operation payload, so replay is idempotent.
 */
export async function reconcileUnfinishedSteps(
  journal: ExecutionJournal,
  runId: string,
): Promise<string[]> {
  const notes: string[] = [];
  const steps = journal.unfinishedSteps(runId);
  for (const step of steps) {
    let payload: {
      path?: string;
      content?: string;
      oldString?: string;
      newString?: string;
      count?: number;
    } = {};
    try {
      payload = JSON.parse(step.payload_json || "{}");
    } catch {
      payload = {};
    }
    try {
      if (step.kind === "write_file" && payload.path && typeof payload.content === "string") {
        const current = await readFile(payload.path, "utf8").catch(() => undefined);
        if (current !== payload.content) {
          await writeFile(payload.path, payload.content, "utf8");
          notes.push(`reconciled write_file ${payload.path}`);
        } else {
          notes.push(`write_file ${payload.path} already applied`);
        }
        journal.completeStep(step.id, { reconciled: true });
      } else if (step.kind === "edit_file" && payload.path && typeof payload.oldString === "string" && typeof payload.newString === "string") {
        const current = await readFile(payload.path, "utf8").catch(() => undefined);
        if (current === undefined) {
          journal.failStep(step.id, "reconcile: target file missing");
          notes.push(`edit_file ${payload.path}: target missing, marked failed`);
        } else {
          const hasOld = current.includes(payload.oldString);
          const hasNew = current.includes(payload.newString);
          if (!hasOld) {
            if (hasNew) {
              journal.completeStep(step.id, { reconciled: true });
              notes.push(`edit_file ${payload.path} already applied`);
            } else {
              journal.failStep(step.id, "reconcile: oldString no longer matches");
              notes.push(`edit_file ${payload.path}: oldString no longer matches, marked failed`);
            }
          } else {
            const next = applyEdit(current, payload.oldString, payload.newString, payload.count ?? 1);
            if (next === undefined) {
              journal.failStep(step.id, "reconcile: oldString no longer matches");
              notes.push(`edit_file ${payload.path}: oldString no longer matches, marked failed`);
            } else {
              await writeFile(payload.path, next, "utf8");
              journal.completeStep(step.id, { reconciled: true });
              notes.push(`reconciled edit_file ${payload.path}`);
            }
          }
        }
      } else {
        journal.failStep(step.id, "reconcile: non-replayable step (bash or malformed payload)");
        notes.push(`step ${step.kind}#${step.id} not replayable, marked failed`);
      }
    } catch (err) {
      journal.failStep(step.id, `reconcile failed: ${(err as Error).message}`);
      notes.push(`reconcile of ${step.kind}#${step.id} failed: ${(err as Error).message}`);
    }
  }
  return notes;
}
