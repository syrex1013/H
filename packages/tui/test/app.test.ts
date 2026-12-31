import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiAltScreen, stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { defaultConfig, HarnessContext } from "@h/core";
import { runTuiApp } from "../src/app.ts";

class TestTerminal implements Terminal {
  columns = 100;
  rows = 26;
  kittyProtocolActive = false;
  send!: (data: string) => void;
  resize!: () => void;
  stopped = false;
  start(input: (data: string) => void, resize: () => void) { this.send = input; this.resize = resize; }
  stop() { this.stopped = true; }
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}

  type(text: string) {
    for (const char of text) this.send(char);
  }
  submit(text: string) {
    this.type(text);
    this.send("\r");
  }
}

let dir: string;
let terminal: TestTerminal;
let ui: TuiAltScreen;
let ctx: HarnessContext;
let done: Promise<void> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-tui-"));
  const config = structuredClone(defaultConfig);
  config.providers.local = { kind: "openai-compatible", models: ["gpt-5", "other"] };
  config.models.main = "local/other";
  config.privacy.airplane = true;
  config.memory.provider = "none";
  ctx = new HarnessContext({ config, cwd: dir, dataDir: dir, interactive: true });
  terminal = new TestTerminal();
  ui = new TuiAltScreen(terminal);
});

afterEach(async () => {
  if (done && !terminal.stopped) {
    if (ui.hasOverlay()) terminal.send("\x1b");
    terminal.send("\x03");
    terminal.send("\x03");
    await done;
  }
  done = undefined;
  server?.stop(true);
  server = undefined;
  await rm(dir, { recursive: true, force: true });
});

function screen() {
  return ui.getScreenLines().map((row) => stripTerminalSequences(row).trimEnd()).join("\n");
}

async function see(text: string) {
  const end = Date.now() + 1800;
  while (!screen().includes(text) && Date.now() < end) await Bun.sleep(16);
  expect(screen()).toContain(text);
}

async function start() {
  done = runTuiApp(ctx, { modelRef: "local/gpt-5" }, ui);
  await see("local/gpt-5");
}

test("Pi editor, fast slash completion, filtered pickers, resize and clean exit", async () => {
  terminal.columns = 80;
  terminal.rows = 21;
  await start();
  expect(screen()).toContain("New session");
  expect(screen()).toContain("|###########| |");
  expect(screen()).toContain("Plan, build, test, review");
  expect(screen()).toContain("Ctrl+X     Timeline and branches");
  expect(screen()).toContain("Ctrl+P     Pin a draft mid-run");
  expect(ui.getScreenLines().every((row) => visibleWidth(row) <= 80)).toBe(true);
  terminal.send("?");
  await see("Find a command");
  terminal.send("\x1b");
  await see("Describe a task");
  terminal.send("\x1b[Z");
  await see("Approval mode");
  terminal.send("\x1b");
  await see("Describe a task");
  terminal.columns = 100;
  terminal.rows = 26;
  terminal.resize();
  terminal.send("/");
  await see("Browse commands");
  terminal.submit("help");
  await see("Find a command");
  terminal.send("\x1b");
  await see("Describe a task");
  terminal.send("\x0c");
  await see("Enter another model");
  terminal.submit("other");
  await see("Describe a task");
  expect(screen()).toContain("local/other");
  expect(ctx.opts.config.models.main).toBe("local/other");
  terminal.submit("/plan");
  await see("● plan");
  terminal.submit("/rename Layout pass");
  await see("Layout pass");
  const original = ctx.session.id;
  terminal.submit("/new");
  await see("New session");
  expect(ctx.session.id).not.toBe(original);
  const second = ctx.session.id;
  terminal.type("draft for second session");
  terminal.send("\x12");
  await see("Find by name");
  terminal.submit("Layout");
  await see("Layout pass");
  await see("Describe a task");
  expect(ctx.toolCtx.session.id).toBe(original);
  expect(screen()).not.toContain("draft for second session");
  terminal.submit(`/resume ${second}`);
  await see("draft for second session");
  terminal.send("\x03");
  terminal.columns = 35;
  terminal.rows = 10;
  terminal.resize();
  await see("Ask H");
  expect(ui.getScreenLines().every((row) => visibleWidth(row) <= 35)).toBe(true);
  terminal.type("draft");
  terminal.send("\x03");
  await see("Ask H");
  terminal.send("\x04");
  await done;
  expect(terminal.stopped).toBe(true);
});

test("goal draft, pinned tasks, permission gate and explicit resume survive session switches", async () => {
  const checks = "bun check.ts";
  ctx.opts.config.goals = { testCommand: checks, maxAttempts: 2 };
  await Bun.write(join(dir, "check.ts"), `if (!await Bun.file("first-attempt").exists()) {
    await Bun.write("first-attempt", "checked");
    process.exit(1);
  }
  console.log("checked");`);
  await Bun.write(join(dir, ".h/todos.json"), JSON.stringify([
    { id: "one", title: "Inspect inputs", status: "done" },
    { id: "two", title: "Build parser", status: "in_progress" },
    { id: "three", title: "Cover empty inputs", status: "pending" },
  ]));
  let requests = 0;
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { stream, model } = await request.json() as { stream?: boolean; model: string };
      requests++;
      const base = { id: "c", created: 1, model };
      if (!stream) return Response.json({ ...base, object: "chat.completion", choices: [
        { index: 0, message: { role: "assistant", content: "PASS\nVerified the parser" }, finish_reason: "stop" },
      ] });
      const chunk = { ...base, object: "chat.completion.chunk", choices: [
        { index: 0, delta: { role: "assistant", content: requests === 1 ? "Plan for parser" : "Implemented" }, finish_reason: "stop" },
      ] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  ctx.opts.config.providers.local.baseURL = `http://127.0.0.1:${server.port}/v1`;
  await start();
  await see("Cover empty inputs");
  expect(screen()).toContain("Project tasks  1/3  Build parser");
  terminal.send("\x14");
  await see("1/3 complete");
  expect(screen()).not.toContain("Cover empty inputs");
  expect(screen()).not.toContain("Build parser");
  terminal.submit("/plan");
  await see("● plan");
  terminal.type("Finish parser");
  terminal.send("\x07");
  await see("/goal Finish parser");
  terminal.send("\r");
  await see("Goal paused");
  expect(screen()).toContain("● Build");
  expect(screen()).toContain("Attempt 1/2");
  const id = ctx.session.id;
  terminal.submit("/new");
  await see("New session");
  terminal.submit(`/resume ${id}`);
  await see("Use /continue to resume");
  expect(screen()).not.toContain("Inspect the project.");
  expect(requests).toBe(1);
  terminal.submit("/default");
  await see("● default");
  ctx.opts.config.goals!.testCommand = "bun test";
  terminal.submit("/continue");
  await see("Check command changed");
  expect(screen()).toContain("bun check.ts");
  terminal.send("\x1b[B");
  terminal.send("\r");
  await see("Allow bash?");
  expect(screen()).toContain(checks);
  expect(screen()).toContain("Allow this check until the goal pauses or finishes");
  terminal.send("\x1b[B");
  terminal.send("\x1b[B");
  terminal.send("\r");
  await see("Goal passed");
  expect(screen()).toContain("Verified the parser");
  expect(requests).toBe(4);
  terminal.submit("/progress");
  await see("Goal passed · review · 2/2");
  expect(screen()).toContain(".h/plans/");
  const approval = ctx.toolCtx.approval.decide({ tool: "bash", command: checks, title: checks, goalCheck: true });
  await see("Allow bash?");
  terminal.send("\x1b");
  expect((await approval).verdict).toBe("deny");
});

test("questions, approval denial and Escape leave editor usable", async () => {
  await start();
  const question = ctx.toolCtx.askUser!({ question: "Which label?" });
  await see("Which label?");
  terminal.submit("Project notes");
  expect(await question).toBe("Project notes");
  const choice = ctx.toolCtx.askUser!({ question: "Choose", options: ["One", "Two"] });
  await see("One");
  terminal.send("\x1b[B");
  terminal.send("\r");
  expect(await choice).toBe("Two");
  const files = ctx.registry.toAiTools(ctx.toolCtx);
  terminal.columns = 48;
  terminal.rows = 12;
  terminal.resize();
  const write = files.write.execute!({ path: "secret.txt", content: "unchanged ".repeat(30) + "last-line" },
    { toolCallId: "test", messages: [], context: {} });
  await see("Allow write?");
  expect(screen()).toContain("secret.txt");
  expect(screen()).not.toContain("last-line");
  terminal.send("\x1b[6~");
  await see("last-line");
  terminal.send("\x1b");
  expect(await write).toMatchObject({ isError: true });
  expect(await Bun.file(join(dir, "secret.txt")).exists()).toBe(false);
  terminal.submit("/status");
  await see(ctx.session.id);
});

test("missing model keeps the prompt editable and supports multiline drafts", async () => {
  delete ctx.opts.config.models.main;
  done = runTuiApp(ctx, {}, ui);
  await see("Choose model");
  terminal.type("first line");
  terminal.send("\n");
  terminal.submit("second line");
  await see("No model selected");
  expect(screen()).toContain("❯ first line\n   second line");
  expect(ctx.session.seq).toBe(0);
});

test("real agent streams before completion, shows tool results and restores usage once", async () => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const models: string[] = [];
  const prompts: string[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { model, messages } = await request.json() as { model: string; messages: { role: string; content: string }[] };
      models.push(model);
      prompts.push(messages.filter((m) => m.role === "user").at(-1)!.content);
      const first = ++calls === 1;
      const stream = new ReadableStream({
        async start(output) {
          function send(delta: object, finish_reason: string | null = null) {
            const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model,
              choices: [{ index: 0, delta, finish_reason }],
              usage: finish_reason ? { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } : undefined };
            output.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
          send({ role: "assistant", content: first ? "**Streaming** now" : "Final answer" });
          if (first) {
            await release.promise;
            send({ tool_calls: [{ index: 0, id: "read1", type: "function",
              function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) } }] });
          }
          send({}, first ? "tool_calls" : "stop");
          output.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          output.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  ctx.opts.config.providers.local.baseURL = `http://127.0.0.1:${server.port}/v1`;
  await Bun.write(join(dir, "note.txt"), "first row\nhidden second row");
  await start();
  terminal.submit("Read notes");
  try {
    await see("Streaming now");
    expect(screen()).toContain("Esc stop");
    terminal.type("Keep filenames unchanged");
    terminal.send("\x10"); // Ctrl+P
    await see("1 pinned");
    terminal.submit("/pin Include line numbers");
    await see("2 pinned");
    terminal.send("\x18"); // Ctrl+X
    await see("snapshot");
    terminal.send("\x1b");
    await see("Draft your next message");
    terminal.type("next draft");
  } finally {
    release.resolve();
  }
  await see("Final answer");
  await see("240 in  60 out");
  expect(models).toEqual(["gpt-5", "gpt-5"]);
  expect(prompts[0]).toBe("Read notes");
  expect(prompts[1]).toContain("Keep filenames unchanged");
  expect(prompts[1]).toContain("Include line numbers");
  expect(screen()).toContain("next draft");
  expect(screen()).toContain("✓ read  note.txt");
  expect(screen()).not.toContain("hidden second row");
  terminal.send("\x0f");
  await see("hidden second row");
  terminal.send("\x03");
  const id = ctx.session.id;
  terminal.submit("/new");
  await see("New session");
  expect(screen()).not.toContain("Keep filenames unchanged");
  expect(screen()).not.toContain("Read notes");
  terminal.submit(`/resume ${id}`);
  await see("Final answer");
  expect(screen()).toContain("2 pinned  Include line numbers");
  expect(screen()).toContain("240 in  60 out");
  expect(screen().match(/Read notes/g)).toHaveLength(1);
  terminal.send("\x1b[A");
  await see("❯ Read notes");
});

test("pin management stays local, survives compaction and removes a selected pin", async () => {
  await start();
  terminal.submit("/pin Keep public interfaces stable");
  await see("1 pinned");
  terminal.submit("/pin Preserve docs");
  await see("2 pinned");
  await ctx.sessionLog.append(ctx.session, { type: "message", role: "user", content: "Earlier message" });
  terminal.submit("/compact");
  await see("Compacted ·");
  terminal.submit("/pins");
  await see("Pinned instructions");
  terminal.send("\r");
  await see("Remove from future requests");
  terminal.send("\x1b[B");
  terminal.send("\r");
  await see("Removed pin #1");
  expect([...(await ctx.sessionLog.open(ctx.session.id)).pins.values()]).toEqual(["Preserve docs"]);
});

test("timeline filters and forks one turn without overwriting files and comparison excludes its shared cost", async () => {
  terminal.columns = 56;
  terminal.rows = 17;
  await start();
  const parent = ctx.session.id;
  for (const [title, tokens] of [["First design", 330], ["Revised design", 510]] as const) {
    await ctx.sessionLog.append(ctx.session, { type: "message", role: "user", content: title });
    await ctx.sessionLog.append(ctx.session, { type: "message", role: "assistant", content: `Answer to ${title}` });
    await ctx.sessionLog.append(ctx.session, { type: "usage", inputTokens: tokens, outputTokens: 10, costUsd: 0.25, model: "local/gpt-5", meta: { scope: "step" } });
    await ctx.sessionLog.append(ctx.session, { type: "usage", inputTokens: tokens, outputTokens: 10, costUsd: 0.25, model: "local/gpt-5", meta: { scope: "turn" } });
  }
  await Bun.write(join(dir, "current.txt"), "keep this edit");
  terminal.send("\x18"); // Ctrl+X
  await see("Timeline   1 of 2");
  terminal.type("first");
  await see("Timeline   1 of 1");
  expect(screen()).not.toContain("Revised design");
  expect(screen()).toContain("Enter fork here");
  expect(ui.getScreenLines().every((row) => visibleWidth(row) <= 56)).toBe(true);
  terminal.send("\r");
  await see("Fork after #4");
  terminal.submit("Alternate");
  await see("Branch · Alternate");
  expect(ctx.session.id).not.toBe(parent);
  expect(ctx.session.seq).toBe(5);
  expect(ctx.toolCtx.session.id).toBe(ctx.session.id);
  expect((await ctx.sessionLog.readAll(parent)).length).toBe(8);
  expect(await Bun.file(join(dir, "current.txt")).text()).toBe("keep this edit");
  terminal.columns = 110;
  terminal.rows = 28;
  terminal.resize();
  terminal.submit(`/compare ${parent}`);
  await see("shared history excluded");
  expect(screen()).toContain("510 in · 10 out");
  expect(screen()).toContain("0 in · 0 out");
  expect(screen()).not.toContain("840 in");
});

test("local checks need no model, report drift and stage a rerun without auto-executing it", async () => {
  ctx.opts.config.models.main = undefined;
  ctx.opts.config.approval.allow = ["write", "bash:bun check.ts"];
  ctx.opts.config.privacy.redactPatterns = ["private_marker"];
  done = runTuiApp(ctx, {}, ui);
  await see("Choose a model");
  await ctx.beginRun();
  await ctx.registry.get("write")!.run({ path: "sample.ts", content: "first" }, ctx.toolCtx);
  const marker = join(dir, "marker");
  await Bun.write(join(dir, "check.ts"), `const n = await Bun.file("marker").exists() ? 2 : 1;
    await Bun.write("marker", String(n)); console.log("check number", n, "private_marker")`);
  terminal.submit("/check bun check.ts");
  await see("Check passed");
  expect(screen()).toContain("check number 1 [REDACTED]");
  await Bun.write(join(dir, "sample.ts"), "second");
  terminal.submit("/proof");
  await see("changed  sample.ts");
  expect(screen()).not.toContain("private_marker");
  terminal.send("\r");
  await see("❯ /check bun check.ts");
  expect(await Bun.file(marker).text()).toBe("1");
  terminal.send("\r");
  await see("check number 2");
  terminal.submit("/proof");
  await see("unchanged  sample.ts");
  await Bun.write(join(dir, "sample.ts"), "third");
  terminal.send("\x12");
  await see("! changed  sample.ts");
  expect(await Bun.file(marker).text()).toBe("2");
  terminal.send("\x1b[B");
  await see("check number 1 [REDACTED]");
  terminal.send("\x1b");
  await see("Describe a task");
});

test("Escape cancels provider backoff without retrying", async () => {
  let calls = 0;
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      calls++;
      return Response.json({ error: { message: "429 too large, try again in 0.3s" } }, { status: 400 });
    },
  });
  ctx.opts.config.providers.local.baseURL = `http://127.0.0.1:${server.port}/v1`;
  await start();
  terminal.submit("Try once");
  await see("429 too large");
  terminal.send("\x1b");
  await see("Interrupted");
  await Bun.sleep(600);
  expect(calls).toBe(1);
  expect(ctx.journal.interruptedRunsForSession(ctx.session.id)).toHaveLength(1);
});
