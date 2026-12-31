import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools } from "../src/tools/builtin/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { SessionHandle } from "../src/session/store.ts";
import { SessionStore } from "../src/store/sessions.ts";
import { SessionLog } from "../src/session/store.ts";
import { openDatabase, migrate } from "../src/store/db.ts";
import { ExecutionJournal } from "../src/journal/journal.ts";
import { ApprovalManager } from "../src/approval/manager.ts";
import { LocalSandbox } from "../src/sandbox/local.ts";
import { defaultConfig } from "../src/config/defaults.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-tools-"));
  await Bun.write(join(dir, "a.txt"), "alpha line\nbeta line\n");
  await Bun.write(join(dir, "b.txt"), "beta again\n");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function toolCtx(): ToolContext {
  const db = openDatabase(join(dir, ".h", "h.db"));
  migrate(db);
  const store = new SessionStore(db);
  const sessionLog = new SessionLog(dir, store);
  const handle: SessionHandle = { id: "s1", seq: 0, file: sessionLog.sessionPath("s1"), store, pins: new Map() };
  const journal = new ExecutionJournal(db);
  return {
    cwd: dir,
    sandbox: new LocalSandbox(),
    approval: new ApprovalManager({ mode: "yolo", allow: [], deny: [] }),
    journal,
    runId: journal.createRun("s1"),
    session: { id: handle.id, handle, log: sessionLog },
    config: structuredClone(JSON.parse(JSON.stringify(defaultConfig))),
  };
}

const get = (name: string) => {
  const t = builtinTools.find((t) => t.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe("read tool", () => {
  it("returns numbered lines", async () => {
    const res = await get("read").run({ path: "a.txt" }, toolCtx());
    expect(res.content).toContain("     1\talpha line");
  });
  it("pages with offset/limit", async () => {
    const ctx = toolCtx();
    await Bun.write(join(dir, "big.txt"), Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n"));
    const res = await get("read").run({ path: "big.txt", offset: 25, limit: 10 }, ctx);
    expect(res.content).toContain("line24");
    expect(res.content).not.toContain("line0\n");
  });
  it("errors on missing file", async () => {
    const res = await get("read").run({ path: "nope.txt" }, toolCtx());
    expect(res.isError).toBe(true);
  });
});

describe("write + edit tools", () => {
  it("write creates then edit replaces", async () => {
    const ctx = toolCtx();
    const target = join(dir, "f.txt");
    await get("write").run({ path: target, content: "one\ntwo\n" }, ctx);
    expect(await Bun.file(target).text()).toBe("one\ntwo\n");
    const res = await get("edit").run({ path: target, oldString: "two", newString: "2" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(await Bun.file(target).text()).toBe("one\n2\n");
  });
  it("edit fails on missing oldString", async () => {
    const ctx = toolCtx();
    const target = join(dir, "f2.txt");
    await Bun.write(target, "keep");
    const res = await get("edit").run({ path: target, oldString: "nope", newString: "x" }, ctx);
    expect(res.isError).toBe(true);
    expect(await Bun.file(target).text()).toBe("keep");
  });
  it("edit replaces exactly count occurrences", async () => {
    const ctx = toolCtx();
    const target = join(dir, "f3.txt");
    await Bun.write(target, "x x x");
    await get("edit").run({ path: target, oldString: "x", newString: "y", count: 2 }, ctx);
    expect(await Bun.file(target).text()).toBe("y y x");
  });
});

describe("grep / glob / ls / bash", () => {
  it("grep finds matches", async () => {
    const res = await get("grep").run({ pattern: "beta" }, toolCtx());
    expect(res.content).toContain("beta");
  });
  it("glob finds files", async () => {
    const res = await get("glob").run({ pattern: "*.txt" }, toolCtx());
    expect(res.content).toContain("a.txt");
  });
  it("ls lists entries", async () => {
    const res = await get("ls").run({}, toolCtx());
    expect(res.content).toContain("a.txt");
  });
  it("bash runs and reports exit code", async () => {
    const res = await get("bash").run({ command: "echo hi" }, toolCtx());
    expect(res.isError).toBeUndefined();
    expect(res.content).toContain("hi");
    expect(res.content).toContain("exit 0");
  });
  it("bash reports non-zero exit as error", async () => {
    const res = await get("bash").run({ command: "echo boom >&2; exit 3" }, toolCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("exit 3");
    expect(res.content).toContain("boom");
  });
  it("bash kills on timeout", async () => {
    const res = await get("bash").run({ command: "sleep 5", timeoutMs: 300 }, toolCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("timed out");
  }, 5000);
});

describe("todo tool", () => {
  it("adds, lists, updates", async () => {
    const ctx = toolCtx();
    await get("todo").run({ action: "add", title: "first" }, ctx);
    await get("todo").run({ action: "add", title: "second" }, ctx);
    const listed = await get("todo").run({ action: "list" }, ctx);
    expect(listed.content).toContain("first");
    const updated = await get("todo").run({ action: "update", id: "t1", status: "done" }, ctx);
    expect(updated.content).toContain("done");
  });

  it("accepts Claude TodoWrite payloads and file_path aliases", async () => {
    const ctx = toolCtx();
    await get("todo").run({ todos: [{ content: "ship it", status: "in_progress" }] }, ctx);
    const listed = await get("todo").run({ action: "list" }, ctx);
    expect(listed.content).toContain("ship it");
    const target = join(dir, "alias.txt");
    await get("write").run({ file_path: target, content: "alpha\n" }, ctx);
    await get("edit").run({ file_path: target, old_string: "alpha", new_string: "beta", replace_all: true }, ctx);
    expect(await Bun.file(target).text()).toBe("beta\n");
  });
});

describe("tool registry", () => {
  it("cancels a foreground shell before its pending write", async () => {
    const registry = new ToolRegistry();
    registry.register(get("bash"));
    const controller = new AbortController();
    const shell = registry.toAiTools(toolCtx()).bash;
    const running = shell.execute!(
      { command: "echo ready > started; sleep 0.4; echo late > finished" },
      { toolCallId: "test", messages: [], context: {}, abortSignal: controller.signal },
    );
    const started = join(dir, "started");
    const deadline = Date.now() + 1000;
    while (!(await Bun.file(started).exists()) && Date.now() < deadline) await Bun.sleep(20);
    controller.abort();
    expect(await running).toMatchObject({ isError: true });
    expect(await Bun.file(started).exists()).toBe(true);
    expect(await Bun.file(join(dir, "finished")).exists()).toBe(false);
  });

  it("exposes each tool once so request schemas stay small", () => {
    const registry = new ToolRegistry();
    registry.registerAll(builtinTools);
    const tools = registry.toAiTools(toolCtx());
    expect(Object.keys(tools).sort()).toEqual(builtinTools.map((t) => t.name).sort());
  });

  it("caps oversized tool results before they re-enter the model", async () => {
    const registry = new ToolRegistry();
    registry.registerAll(builtinTools);
    const ctx = toolCtx();
    ctx.config.contextos.toolResultSoftCapTokens = 20;
    await Bun.write(join(dir, "big.txt"), "line\n".repeat(80));
    const tools = registry.toAiTools(ctx);
    const read = tools.read as { execute: (input: unknown, opts: unknown) => Promise<{ content: string }> };
    const out = await read.execute({ path: "big.txt" }, { toolCallId: "t", messages: [] });
    expect(out.content).toContain("[truncated");
    expect(out.content.length).toBeLessThan(160);
  });
});

describe("claude-compat tools", () => {
  it("runs a background shell and reads its output", async () => {
    const ctx = toolCtx();
    const started = await get("bash").run({ command: "echo bg-ok", run_in_background: true }, ctx);
    const id = (started.meta as { shell_id: string }).shell_id;
    await Bun.sleep(50);
    const out = await get("bashoutput").run({ bash_id: id }, ctx);
    expect(out.content).toContain("bg-ok");
  });

  it("loads a skill by name", async () => {
    const skillDir = join(dir, ".h", "skills", "demo");
    await Bun.write(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n\nDo the demo.\n");
    const res = await get("skill").run({ skill: "demo" }, toolCtx());
    expect(res.content).toContain("Do the demo.");
  });

  it("edits a notebook cell", async () => {
    const path = join(dir, "n.ipynb");
    await Bun.write(path, JSON.stringify({ cells: [{ cell_type: "code", source: "print(1)", id: "a" }] }));
    const res = await get("notebookedit").run({ notebook_path: path, cell_id: "a", new_source: "print(2)" }, toolCtx());
    expect(res.isError).toBeUndefined();
    expect(await Bun.file(path).text()).toContain("print(2)");
  });
});
