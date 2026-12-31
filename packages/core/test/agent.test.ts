import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessContext, defaultConfig, createFakeModel } from "../src/index.ts";
import { runTurn } from "../src/agent/runner.ts";
import type { Config } from "../src/config/schema.ts";
import type { SessionEvent } from "../src/session/events.ts";

let dir: string;
let dataDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-agent-"));
  dataDir = await mkdtemp(join(tmpdir(), "h-agent-data-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
});

function testConfig(): Config {
  const cfg = structuredClone(JSON.parse(JSON.stringify(defaultConfig))) as Config;
  cfg.approval.mode = "yolo";
  return cfg;
}

interface Harness {
  ctx: HarnessContext;
  runTurnOnce(model: ReturnType<typeof createFakeModel>, prompt?: string, opts?: { onEvent?: (e: never) => void }): Promise<Awaited<ReturnType<typeof runTurn>>>;
  events(): Promise<SessionEvent[]>;
}

async function makeHarness(): Promise<Harness> {
  const ctx = new HarnessContext({ config: testConfig(), cwd: dir, dataDir, interactive: false });
  await ctx.init();
  await ctx.beginRun();
  return {
    ctx,
    events: () => ctx.sessionLog.readAll(ctx.session.id),
    // biome-ignore lint: cast to generic options type for tests
    runTurnOnce: (model, prompt, _opts) =>
      runTurn({
        prompt,
        system: "test system",
        model: model as never,
        modelRef: "fake/test-model",
        tools: ctx.registry.toAiTools(ctx.toolCtx),
        session: ctx.session,
        sessionLog: ctx.sessionLog,
        journal: ctx.journal,
        toolCtx: ctx.toolCtx,
        config: ctx.opts.config,
      }),
  };
}

describe("runTurn (fake model)", () => {
  it("runs a plain-text turn and persists user + assistant + usage events", async () => {
    const h = await makeHarness();
    const model = createFakeModel("fake/m", [{ text: "hello there" }]);
    const result = await h.runTurnOnce(model, "hi");
    expect(result.text).toBe("hello there");
    const events = await h.events();
    expect(events[0].type).toBe("message");
    expect((events[0] as { role: string }).role).toBe("user");
    const assistant = events.find((e) => e.type === "message" && (e as { role: string }).role === "assistant");
    expect(assistant).toBeDefined();
    expect(events.some((e) => e.type === "usage")).toBe(true);
  });

  it("executes a scripted tool call and persists tool results", async () => {
    const h = await makeHarness();
    const target = join(dir, "out.txt");
    const model = createFakeModel("fake/m", [
      { toolCalls: [{ toolName: "write", input: { path: target, content: "created" } }] },
      { text: "done" },
    ]);
    await h.runTurnOnce(model, "please write the file");
    const content = await Bun.file(target).text();
    expect(content).toBe("created");
    const events = await h.events();
    const toolMsg = events.find((e) => e.type === "message" && (e as { role: string }).role === "tool");
    expect(toolMsg).toBeDefined();
    const persisted = (toolMsg as { content: { text: string }[] }).content[0].text;
    expect(persisted).toContain("wrote");
    // journal recorded the write step as done
    const steps = ctxSteps(h);
    expect(steps.some((s) => s.kind === "write_file" && s.status === "done")).toBe(true);
  });

  it("feeds prior conversation history on the next turn", async () => {
    const h = await makeHarness();
    const m1 = createFakeModel("fake/m", [{ text: "first reply" }]);
    await h.runTurnOnce(m1, "turn one");
    const m2 = createFakeModel("fake/m", [{ text: "second reply" }]);
    await h.runTurnOnce(m2);
    expect((m2 as unknown as { calls: unknown[] }).calls.length).toBe(1);
    const promptMessages = (m2 as unknown as { calls: { prompt: { role: string; content: unknown }[] }[] }).calls[0].prompt;
    const roles = promptMessages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => m.role);
    expect(roles).toEqual(["user", "assistant"]);
  });
});

// helper to fetch journal steps through the harness db
import { openDatabase } from "../src/store/db.ts";
function ctxSteps(h: Harness) {
  const db = openDatabase(join(dataDir, "h.db"));
  return db.query<{ kind: string; status: string }, []>("SELECT kind, status FROM journal_steps").all();
}
