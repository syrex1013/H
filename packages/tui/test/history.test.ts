import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, HarnessContext, type SessionEvent } from "@h/core";
import { compareHistory, readHistory, timeline } from "../src/history.ts";

test("sibling comparisons charge only work after the earlier branch point", () => {
  const usage = (seq: number, inputTokens: number): SessionEvent => ({
    type: "usage", seq, ts: seq, model: "local/test", inputTokens, outputTokens: 0, costUsd: 0, meta: { scope: "step" },
  });
  const branch = (seq: number): SessionEvent => ({ type: "branch", seq, ts: seq, parentId: "root" });
  const a = { id: "a", title: "Left", events: [usage(1, 200), branch(2), usage(3, 10)] };
  const b = { id: "b", title: "Right", events: [usage(1, 200), usage(2, 20), branch(3), usage(4, 30)] };
  const result = compareHistory(a, b);
  expect(result.shared).toBe(1);
  expect(result.left.inputTokens).toBe(10);
  expect(result.right.inputTokens).toBe(50);
  expect(compareHistory(a, { ...b, events: [usage(1, 200)] }).shared).toBe(0);
});

test("old sessions recover recorded paths for comparison without changing the saved transcript", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "h-history-"));
  try {
    const config = structuredClone(defaultConfig);
    config.memory.provider = "none";
    config.privacy.airplane = true;
    const ctx = new HarnessContext({ config, cwd, dataDir: cwd, interactive: false });
    await ctx.init();
    const runId = await ctx.beginRun();
    await ctx.sessionLog.append(ctx.session, { type: "message", role: "user", content: "Edit helpers" });
    for (const name of ["helper.ts", ".env"]) {
      const row = ctx.journal.beginStep(runId, ctx.session.id, { kind: "write_file", idemKey: name, payload: { path: join(cwd, name) } });
      ctx.journal.completeStep(row.id, {});
      await ctx.sessionLog.append(ctx.session, { type: "journal_entry", kind: "write_file", status: "done", runId, stepNo: row.step_no });
    }
    const before = await Bun.file(ctx.session.file).text();
    const entries = timeline(await readHistory(ctx, ctx.session.id));
    expect(entries[0].summary.files).toEqual(["helper.ts"]);
    expect(await Bun.file(ctx.session.file).text()).toEqual(before);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});
