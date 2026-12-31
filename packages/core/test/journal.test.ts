import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, migrate } from "../src/store/db.ts";
import { ExecutionJournal } from "../src/journal/journal.ts";
import { reconcileUnfinishedSteps } from "../src/journal/reconcile.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-journal-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ExecutionJournal", () => {
  it("begins and completes steps idempotently on the same idem key", () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    const step = j.beginStep(runId, "s1", { kind: "write_file", idemKey: "write:/tmp/a", payload: { path: "/tmp/a" } });
    j.completeStep(step.id, { ok: 1 });
    // re-begin same idem key on same run: replaced, not duplicated
    const again = j.beginStep(runId, "s1", { kind: "write_file", idemKey: "write:/tmp/a", payload: { path: "/tmp/a" } });
    expect(again.step_no).toBe(step.step_no);
    const rows = j.stepsForRun(runId);
    expect(rows.length).toBe(1);
  });
});

describe("reconcileUnfinishedSteps (crash resume)", () => {
  it("replays an unfinished write_file with the journaled content", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    const target = join(dir, "crashed.txt");
    j.beginStep(runId, "s1", {
      kind: "write_file",
      idemKey: `write:${target}`,
      payload: { path: target, content: "final content" },
    });
    // process died before completing the step; file never written
    const notes = await reconcileUnfinishedSteps(j, runId);
    expect(notes.some((n) => n.includes("reconciled write_file"))).toBe(true);
    expect(await Bun.file(target).text()).toBe("final content");
    const steps = j.unfinishedSteps(runId);
    expect(steps.length).toBe(0);
  });

  it("detects an already-applied edit and does not double-apply", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    const target = join(dir, "edit.txt");
    await Bun.write(target, "AA end");
    j.beginStep(runId, "s1", {
      kind: "edit_file",
      idemKey: `edit:${target}`,
      payload: { path: target, oldString: "AA", newString: "BB", count: 1 },
    });
    // crash happened after the write but before completion; file already contains BB
    await Bun.write(target, "BB end");
    const notes = await reconcileUnfinishedSteps(j, runId);
    expect(notes.some((n) => n.includes("already applied"))).toBe(true);
    expect(await Bun.file(target).text()).toBe("BB end");
  });

  it("re-applies an edit that never landed", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    const target = join(dir, "edit2.txt");
    await Bun.write(target, "AA end");
    j.beginStep(runId, "s1", {
      kind: "edit_file",
      idemKey: `edit:${target}`,
      payload: { path: target, oldString: "AA", newString: "BB", count: 1 },
    });
    const notes = await reconcileUnfinishedSteps(j, runId);
    expect(await Bun.file(target).text()).toBe("BB end");
    expect(notes.some((n) => n.includes("reconciled edit_file"))).toBe(true);
  });

  it("marks non-replayable steps (bash) as failed", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    j.beginStep(runId, "s1", { kind: "bash", idemKey: "bash:1", payload: { command: "ls" } });
    const notes = await reconcileUnfinishedSteps(j, runId);
    expect(notes.some((n) => n.includes("not replayable"))).toBe(true);
    expect(j.unfinishedSteps(runId).length).toBe(0);
    const failed = j.stepsForRun(runId).filter((s) => s.status === "failed");
    expect(failed.length).toBe(1);
  });
});
