import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config/defaults.ts";
import { composeWindow } from "../src/context/window.ts";
import { compact } from "../src/context/compaction.ts";
import type { SessionEvent } from "../src/session/events.ts";
import type { Config } from "../src/config/schema.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-ctx-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function cfg(): Config {
  const c = structuredClone(JSON.parse(JSON.stringify(defaultConfig))) as Config;
  c.contextos.headroomTokens = 50; // shrink for tests
  return c;
}

function msg(role: "user" | "assistant" | "tool", content: string, seq: number, extra: Record<string, unknown> = {}): SessionEvent {
  return { type: "message", role, content, seq, ts: 0, ...extra } as SessionEvent;
}

describe("composeWindow", () => {
  it("passes through messages and keeps assistant/tool pairing", async () => {
    const events = [
      msg("user", "hi", 1),
      {
        type: "message",
        role: "assistant",
        content: "",
        seq: 2,
        ts: 0,
        parts: [{ type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "x" } }],
      } as SessionEvent,
      {
        type: "message",
        role: "tool",
        seq: 3,
        ts: 0,
        content: [{ toolCallId: "c1", toolName: "read", text: "file body" }],
      } as SessionEvent,
    ];
    const w = await composeWindow({ events, system: "sys", memoryLines: [], priorSummary: null, config: cfg() });
    const toolMsg = w.messages.find((m) => m.role === "tool") as { content: { toolCallId: string; output: { value: string } }[] };
    expect(toolMsg.content[0].output.value).toBe("file body");
    expect(toolMsg.content[0].toolCallId).toBe("c1");
  });

  it("evicts oversized tool results (L4) before anything else under tight budgets", async () => {
    const big = "x".repeat(400);
    const events = [msg("user", "hi", 1), msg("tool", "", 2, { content: [{ toolCallId: "c1", toolName: "bash", text: big }] })];
    const c = cfg();
    c.contextos.toolResultSoftCapTokens = 10; // any big result paged immediately
    const w = await composeWindow({ events, system: "s", memoryLines: [], priorSummary: null, config: c });
    const toolMsg = w.messages.find((m) => m.role === "tool") as { content: { output: { value: string } }[] };
    expect(toolMsg.content[0].output.value).toContain("[paged out");
    expect(toolMsg.content[0].output.value.length).toBeLessThan(big.length);
  });

  it("compacts oldest half into a summary when over budget (L2)", async () => {
    const events: SessionEvent[] = [];
    let seq = 0;
    for (let i = 0; i < 20; i++) {
      seq++;
      events.push(msg("user", `turn ${i} with padding text `.padEnd(80, "!"), seq));
      seq++;
      events.push(msg("assistant", `assistant reply ${i} `.padEnd(80, "#"), seq));
    }
    const c = cfg();
    c.contextos.headroomTokens = 100;
    c.contextos.toolResultSoftCapTokens = 8_000;
    const w = await composeWindow({ events, system: "s", memoryLines: [], priorSummary: null, config: c, forceCompact: true });
    expect(w.compactedUpToSeq).not.toBeNull();
    expect(w.system).toContain("Compacted earlier turns");
    expect(w.messages.every((m) => m.role !== "system")).toBe(true);
  });

  it("compacts aggressively under a tight request budget", async () => {
    const events: SessionEvent[] = [];
    let seq = 0;
    for (let i = 0; i < 12; i++) {
      seq++;
      events.push(msg("user", `turn ${i} ${"x".repeat(80)}`, seq));
      seq++;
      events.push(msg("assistant", `reply ${i} ${"y".repeat(80)}`, seq));
    }
    const w = await composeWindow({
      events,
      system: "s",
      memoryLines: [],
      priorSummary: null,
      config: cfg(),
      contextLimitTokens: 400,
    });
    expect(w.compactedUpToSeq).not.toBeNull();
    expect(w.messages.length).toBeLessThanOrEqual(4);
  });

  it("rides recalled memory + summary in the cache-stable prefix", async () => {
    const events = [msg("user", "hi", 1)];
    const w = await composeWindow({
      events,
      system: "sys",
      memoryLines: ["- [fact] uses bun", "- [decision] chose sqlite"],
      priorSummary: "earlier summary",
      config: cfg(),
    });
    expect(w.messages[0]?.role).toBe("user");
    expect(w.system).toContain("Memory (recalled)");
    expect(w.system).toContain("Session summary so far");
    expect(w.messages.every((m) => m.role !== "system")).toBe(true);
    expect(w.prefixTokens).toBeGreaterThan(0);
  });
});

describe("compact", () => {
  it("falls back to extractive when no model", async () => {
    const r = await compact([{ role: "user", content: "hello world " + "x".repeat(50) } as never]);
    expect(r.summary.length).toBeGreaterThan(0);
  });
});
