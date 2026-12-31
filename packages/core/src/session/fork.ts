import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sessionId as newSessionId } from "../util/id.ts";
import { findProjectDir } from "../config/index.ts";
import type { SessionLog } from "./store.ts";
import type { SessionStore } from "../store/sessions.ts";

export interface ForkResult {
  id: string;
  parentId: string;
  copiedEvents: number;
}

/** Copy a session transcript into a new branch, optionally truncated at `upToSeq`. */
export async function forkSession(
  log: SessionLog,
  store: SessionStore,
  opts: { parentId: string; cwd: string; label?: string; upToSeq?: number },
): Promise<ForkResult> {
  const parent = store.getSession(opts.parentId);
  if (!parent) throw new Error(`session not found: ${opts.parentId}`);
  const events = await log.readAll(opts.parentId);
  if (opts.upToSeq !== undefined && (!Number.isSafeInteger(opts.upToSeq) || opts.upToSeq < 0 || opts.upToSeq > events.length)) {
    throw new Error("Checkpoint is outside this session.");
  }
  const slice = opts.upToSeq === undefined ? events : events.filter((e) => e.seq <= opts.upToSeq!);
  const id = newSessionId();
  const projectId = store.upsertProject(findProjectDir(opts.cwd));
  const dest = log.sessionPath(id);
  await mkdir(dirname(dest), { recursive: true });
  // Preserve the original sequence references without fsyncing every copied event again.
  await writeFile(dest, slice.map((event) => JSON.stringify(event) + "\n").join(""), { flag: "wx", mode: 0o600, flush: true });
  store.createSession({
    id,
    projectId,
    title: opts.label ?? parent.title,
    parentId: opts.parentId,
    branchLabel: opts.label,
    model: parent.model ?? undefined,
  });
  const handle = await log.open(id);
  await log.append(handle, { type: "branch", parentId: opts.parentId, label: opts.label });
  return { id, parentId: opts.parentId, copiedEvents: slice.length };
}
