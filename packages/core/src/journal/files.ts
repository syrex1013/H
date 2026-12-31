import { createHash } from "node:crypto";
import { relative } from "node:path";
import { isSecretPath } from "../privacy/index.ts";
import type { ToolContext } from "../tools/types.ts";
import type { JournalStepRow } from "./journal.ts";

export function fileDigest(content: string | Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}

export async function recordFileChange(ctx: ToolContext, step: JournalStepRow, file: string, digest: string) {
  await ctx.session.log.append(ctx.session.handle, {
    type: "journal_entry", runId: ctx.runId, stepNo: step.step_no, kind: step.kind, status: "done",
    meta: isSecretPath(file) ? undefined : { path: relative(ctx.cwd, file), digest },
  });
}
