import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, HarnessContext, inspectCheck, latestGoal, readTodos, runGoal, sessionUsage } from "../src/index.ts";

interface RequestBody {
  stream?: boolean;
  model: string;
  messages: { role: string; content: string; tool_call_id?: string; tool_calls?: { id: string }[] }[];
  tools?: { function: { name: string } }[];
}
type Reply = string | { tool: string; input: object } | { error: string };

let dir: string;
let ctx: HarnessContext;
let server: ReturnType<typeof Bun.serve>;
let requests: RequestBody[];
let replies: Reply[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-goal-"));
  requests = [];
  replies = [];
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as RequestBody;
      requests.push(body);
      const reply = replies.shift();
      if (!reply) return new Response("Unexpected request", { status: 400 });
      if (typeof reply === "object" && "error" in reply) {
        return Response.json({ error: { message: reply.error, type: "invalid_request_error" } }, { status: 400 });
      }
      const base = { id: "c", created: 1, model: body.model };
      const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
      const message = typeof reply === "string" ? { role: "assistant", content: reply } : {
        role: "assistant", tool_calls: [{ index: 0, id: `t${requests.length}`, type: "function",
          function: { name: reply.tool, arguments: JSON.stringify(reply.input) } }],
      };
      const reason = typeof reply === "string" ? "stop" : "tool_calls";
      if (!body.stream) return Response.json({ ...base, object: "chat.completion", usage,
        choices: [{ index: 0, message, finish_reason: reason }] });
      const chunks = [message, {}].map((delta, index) => `data: ${JSON.stringify({
        ...base, object: "chat.completion.chunk", usage: index ? usage : undefined,
        choices: [{ index: 0, delta, finish_reason: index ? reason : null }],
      })}\n\n`);
      return new Response(chunks.join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const config = { ...structuredClone(defaultConfig), goals: { testCommand: "bun check.ts" } };
  config.providers.local = { kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.port}/v1` };
  config.models.main = "local/gpt-5";
  config.models.verifier = "local/claude-sonnet-4";
  config.memory.provider = "none";
  config.privacy.airplane = true;
  config.approval.allow = ["write", "edit", "bash:bun check.ts"];
  ctx = new HarnessContext({ config, cwd: dir, dataDir: dir, interactive: false });
});

afterEach(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

test("goal fixes a real failed check, responds to isolated review and records the finished work", async () => {
  await Bun.write(join(dir, "check.ts"), `import { double } from "./double";
if (double(6) !== 12) throw new Error("expected twelve");
console.log("double(6) passed");`);
  replies.push(
    "- [ ] Implement double and test it",
    { tool: "todo", input: { todos: [{ title: "Implement double", status: "in_progress" }] } },
    { tool: "write", input: { path: "double.ts", content: "export const double = (n: number) => n + 2;\n" } },
    "Private builder commentary",
    { tool: "edit", input: { path: "double.ts", oldString: "n + 2", newString: "n * 2" } },
    "Fixed multiplication",
    "FAIL\nCheck negative numbers too",
    { tool: "edit", input: { path: "check.ts", oldString: "double(6) !== 12", newString: "double(6) !== 12 || double(-1) !== -2" } },
    { tool: "todo", input: { action: "update", id: "t1", status: "done" } },
    "Expanded coverage",
    "PASS\nBoth cases pass",
  );
  const phases: string[] = [];
  const result = await runGoal(ctx, "Double numbers", { onProgress: (state) => phases.push(`${state.phase}:${state.status}`) });
  expect(result).toMatchObject({ ok: true, attempts: 3, status: "passed" });
  expect(phases).toEqual(["plan:running", "build:running", "test:running", "build:running", "test:running",
    "review:running", "build:running", "test:running", "review:running", "review:passed"]);
  expect(await Bun.file(result.planPath).text()).toContain("Implement double and test it");
  expect(await Bun.file(join(dir, "double.ts")).text()).toContain("n * 2");
  expect(await Bun.file(join(dir, "check.ts")).text()).toContain("double(-1)");
  expect(readTodos(ctx.toolCtx)[0]?.status).toBe("done");
  expect(ctx.opts.config.approval.mode).toBe("default");
  const planTools = requests[0].tools?.map((t) => t.function.name);
  expect(planTools).toContain("read");
  expect(planTools).not.toContain("write");
  expect(planTools).not.toContain("bash");
  expect(requests[4].messages.at(-1)?.content).toContain("expected twelve");
  expect(requests[7].messages.at(-1)?.content).toContain("Check negative numbers too");
  const reviews = requests.filter((request) => !request.stream);
  expect(reviews).toHaveLength(2);
  for (const review of reviews) {
    expect(review.tools).toBeUndefined();
    expect(review.model).toBe("claude-sonnet-4");
    const prompt = JSON.stringify(review.messages);
    expect(prompt).not.toContain("Private builder commentary");
    expect(prompt).toContain("n * 2");
    expect(prompt).toContain("double(6) passed");
  }
  expect(ctx.ledger.list(ctx.session.id).filter((entry) => entry.kind === "test")).toHaveLength(3);
  const events = await ctx.sessionLog.readAll(ctx.session.id);
  expect(latestGoal(events)?.status).toBe("passed");
  const checks = events.filter((event) => event.type === "check");
  expect(checks.map((event) => event.report.exitCode)).toEqual([1, 0, 0]);
  expect(events.filter((event) => event.type === "review").map((event) => [event.checkSeq, event.passed]))
    .toEqual([[checks[1].seq, false], [checks[2].seq, true]]);
  expect(await inspectCheck(dir, checks[0].report)).toEqual([{ path: "double.ts", state: "changed" }]);
  expect(await inspectCheck(dir, checks[2].report)).toEqual([
    { path: "double.ts", state: "unchanged" }, { path: "check.ts", state: "unchanged" },
  ]);
  await rm(join(dir, "double.ts"));
  expect((await inspectCheck(dir, checks[2].report))[0].state).toBe("missing");
  expect(sessionUsage(events)).toMatchObject({ inputTokens: 1100, outputTokens: 220, unpriced: false });
  await expect(runGoal(ctx)).rejects.toThrow("No unfinished goal");
});

test("cancelled checks resume in a fresh harness without a second plan or build", async () => {
  await Bun.write(join(dir, "check.ts"), 'console.log("checks ran")');
  replies.push("Plan", "Build", "PASS\nChecked");
  const controller = new AbortController();
  const result = await runGoal(ctx, "Test recovery", {
    signal: controller.signal, onProgress: (state) => { if (state.phase === "test") controller.abort(); },
  });
  expect(result.status).toBe("paused");
  expect(requests).toHaveLength(2);
  const differentDirectory = new HarnessContext({ ...ctx.opts, cwd: join(dir, ".h"), sessionId: ctx.session.id });
  await expect(runGoal(differentDirectory)).rejects.toThrow("Resume this goal from");
  const reopened = new HarnessContext({ ...ctx.opts, continueLast: true });
  const next = await runGoal(reopened);
  expect(next).toMatchObject({ status: "passed", attempts: 1, planPath: result.planPath });
  expect(reopened.session.id).toBe(ctx.session.id);
  expect(requests).toHaveLength(3);
  expect(requests.at(-1)?.model).toBe("claude-sonnet-4");
});

test("plan mode pauses before edits, denied checks stay paused and a failed check never passes", async () => {
  ctx.opts.config.approval.mode = "plan";
  replies.push("Read-only checklist", "Build");
  const result = await runGoal(ctx, "Check constraints", { maxAttempts: 1, testCommand: "bun missing.ts" });
  expect(result.status).toBe("paused");
  expect(requests).toHaveLength(1);
  ctx.toolCtx.setApprovalMode?.("default");
  await expect(runGoal(ctx)).rejects.toThrow("Goal check command changed");
  const denied = await runGoal(ctx, undefined, { testCommand: "bun missing.ts" });
  expect(denied.status).toBe("paused");
  expect(ctx.ledger.list(ctx.session.id).some((entry) => entry.kind === "test")).toBe(false);
  const failed = await runGoal(ctx, undefined, { testCommand: "bun check.ts" });
  expect(failed.status).toBe("failed");
  expect(requests).toHaveLength(2);
});

test("unknown pricing stops a budgeted goal before inference", async () => {
  ctx.opts.config.models.main = "local/unpriced";
  ctx.opts.config.budgets.sessionUsdCents = 1;
  await expect(runGoal(ctx, "Check price")).rejects.toThrow("No pricing for local/unpriced");
  expect(requests).toHaveLength(0);
});

test("a tool call that spends the budget cannot start another model step", async () => {
  ctx.opts.config.providers.local.pricing = { "gpt-5": { input: 100, output: 0 } };
  ctx.opts.config.budgets.sessionUsdCents = 1;
  replies.push({ tool: "read", input: { path: "note.txt" } }, "Unexpected second call");
  await Bun.write(join(dir, "note.txt"), "Read only");
  await expect(runGoal(ctx, "Read notes")).rejects.toThrow("session budget exceeded");
  expect(requests).toHaveLength(1);
  expect(ctx.opts.config.approval.mode).toBe("default");
});

test("review rejects ambiguous verdicts despite a successful check", async () => {
  replies.push("Plan", "Build", "PASS: still missing proof");
  await Bun.write(join(dir, "check.ts"), 'console.log("done")');
  const result = await runGoal(ctx, "Check proof", { maxAttempts: 1 });
  expect(result.status).toBe("failed");
  expect(result.text).toContain("FAIL");
  expect(requests).toHaveLength(3);
});

test("session spending spans goal phases and blocks the next model call at the limit", async () => {
  ctx.opts.config.providers.local.pricing = { "gpt-5": { input: 100, output: 0 } };
  ctx.opts.config.budgets.sessionUsdCents = 1;
  replies.push("A plan costs exactly one cent");
  await expect(runGoal(ctx, "Budget the run")).rejects.toThrow("session budget exceeded");
  expect(requests).toHaveLength(1);
  const events = await ctx.sessionLog.readAll(ctx.session.id);
  expect(sessionUsage(events).costUsd).toBeCloseTo(0.01);
  expect(latestGoal(events)).toMatchObject({ status: "paused", phase: "build" });
  await expect(runGoal(ctx)).rejects.toThrow("session budget exceeded");
  expect(requests).toHaveLength(1);
});

test("many tool calls keep the current objective and valid call/result pairs under window pressure", async () => {
  ctx.opts.config.contextos.windowTokens = 5000;
  await ctx.init();
  await ctx.sessionLog.append(ctx.session, { type: "pin", text: "Preserve the emerald API" });
  await Bun.write(join(dir, "notes.txt"), ("details ".repeat(120) + "\n").repeat(60));
  await Bun.write(join(dir, "check.ts"), 'console.log("read notes")');
  replies.push("Read the notes");
  for (let offset = 1; offset <= 32; offset++) replies.push({ tool: "read", input: { path: "notes.txt", offset, limit: 3 } });
  replies.push("Read complete", "PASS\nChecked");
  const result = await runGoal(ctx, "Remember the violet objective");
  expect(result.ok).toBe(true);
  expect(ctx.session.store.getSession(ctx.session.id)?.title).toBe("Remember the violet objective");
  expect(requests).toHaveLength(35);
  const last = requests.at(-2)!.messages;
  expect(last.filter((m) => m.role === "tool").length).toBeLessThan(32);
  expect(last.at(-1)?.role).toBe("tool");
  for (const { messages } of requests) {
    const guidance = messages.filter((m) => m.role === "user").at(-1)?.content;
    expect(guidance?.match(/Preserve the emerald API/g)).toHaveLength(1);
    expect(messages.some((m) => m.role === "system" && m.content.includes("emerald API"))).toBe(false);
  }
  for (const { messages } of requests.slice(1, -1)) {
    expect(messages.filter((m) => m.role === "user").at(-1)?.content).toContain("Remember the violet objective");
    const ids = messages.flatMap((m) => m.tool_calls?.map((call) => call.id) ?? []);
    expect(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(ids);
  }
});

test("a green check cannot certify files rewritten by that command", async () => {
  await Bun.write(join(dir, "check.ts"), 'await Bun.write("sum.ts", "new version")');
  replies.push("Plan", { tool: "write", input: { path: "sum.ts", content: "original" } }, "Built");
  const result = await runGoal(ctx, "Write sum");
  expect(result.status).toBe("paused");
  expect(result.text).toContain("changed during checks");
  expect(requests).toHaveLength(3);
});

test("review sees the last recorded write even when two versions have equal byte counts", async () => {
  await Bun.write(join(dir, "check.ts"), 'if (await Bun.file("value").text() !== "good") throw Error("wrong value")');
  replies.push("Plan",
    { tool: "write", input: { path: "value", content: "oops" } },
    { tool: "write", input: { path: "value", content: "good" } },
    "Built", "PASS\nVerified");
  expect((await runGoal(ctx, "Set the value")).ok).toBe(true);
  expect(requests.at(-1)?.messages.at(-1)?.content).toContain('"content":"good"');
  expect(requests.at(-1)?.messages.at(-1)?.content).not.toContain('"content":"oops"');
});

test("edits during independent review invalidate the verdict even if review says PASS", async () => {
  await Bun.write(join(dir, "check.ts"), 'console.log("checked")');
  replies.push("Plan", { tool: "write", input: { path: "sum.ts", content: "original" } }, "Built", "PASS\nVerified");
  const result = await runGoal(ctx, "Write sum", {
    onEvent(event) {
      if (event.kind === "run-start" && event.model.includes("claude")) writeFileSync(join(dir, "sum.ts"), "edited");
    },
  });
  expect(result.status).toBe("paused");
  expect(result.text).toContain("changed during review");
  const events = await ctx.sessionLog.readAll(ctx.session.id);
  expect(events.some((e) => e.type === "review" && e.passed)).toBe(false);
  replies.push("FAIL\nSource no longer matches");
  const resumed = await runGoal(ctx, undefined, { maxAttempts: 1 });
  expect(resumed.status).toBe("failed");
  const review = requests.at(-1)?.messages.at(-1)?.content;
  expect(review).toContain("Obsolete edit evidence withheld");
  expect(review).not.toContain('"content":"original"');
  expect(review).not.toContain('"content":"edited"');
});

test("retrying a rejected context keeps the active build instructions after forced compaction", async () => {
  ctx.opts.config.contextos.windowTokens = 5000;
  await Bun.write(join(dir, "notes.txt"), "a\nb\nc\nd\ne\nf");
  await Bun.write(join(dir, "check.ts"), 'console.log("done")');
  replies.push("Read the notes");
  for (let offset = 1; offset <= 5; offset++) replies.push({ tool: "read", input: { path: "notes.txt", offset, limit: 1 } });
  replies.push({ error: "Request too large, reduce your message" }, "Finished", "PASS\nVerified");
  const result = await runGoal(ctx, "Complete violet task");
  expect(result.ok).toBe(true);
  expect((await ctx.sessionLog.readAll(ctx.session.id)).some((event) => event.type === "compaction")).toBe(true);
  const retry = requests.at(-2)!.messages;
  expect(retry.filter((m) => m.role === "user").at(-1)?.content).toContain("Goal: Complete violet task");
  expect(retry.at(-1)?.role).toBe("tool");
});
