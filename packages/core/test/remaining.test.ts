import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config/defaults.ts";
import { modelChain, modelFamily } from "../src/providers/router.ts";
import { isSecretPath, redactSecrets, isLocalUrl, assertAirplaneAllowed } from "../src/privacy/index.ts";
import { openDatabase, migrate } from "../src/store/db.ts";
import { ExecutionJournal } from "../src/journal/journal.ts";
import { undoLast } from "../src/session/undo.ts";
import { SessionStore } from "../src/store/sessions.ts";
import { SessionLog } from "../src/session/store.ts";
import { forkSession } from "../src/session/fork.ts";
import { DecisionLedger } from "../src/ledger/store.ts";
import { proposeSkills } from "../src/skillforge/detect.ts";
import { loadSkills, skillsPromptSection } from "../src/skills/load.ts";
import { writeFile, mkdir } from "node:fs/promises";
import type { SessionEvent } from "../src/session/events.ts";
import type { Config } from "../src/config/schema.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-rest-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("router + privacy", () => {
  it("builds a fallback chain and family labels", () => {
    const cfg = structuredClone(JSON.parse(JSON.stringify(defaultConfig))) as Config;
    cfg.models.main = "openai/gpt-5";
    cfg.routing = { fallbacks: { main: ["ollama/llama"] } };
    expect(modelChain(cfg, "main")).toEqual(["openai/gpt-5", "ollama/llama"]);
    expect(modelFamily("anthropic/claude-sonnet-4")).toBe("anthropic");
  });

  it("redacts secrets and detects .env paths", () => {
    expect(redactSecrets("token ghp_abcdefghijklmnopqrstuvwxyz12")).toContain("[REDACTED]");
    expect(isSecretPath("/proj/.env")).toBe(true);
    expect(isSecretPath("/proj/src/a.ts")).toBe(false);
    expect(isLocalUrl("http://127.0.0.1:11434")).toBe(true);
    expect(() => assertAirplaneAllowed(true, "https://api.openai.com", "openai-compatible")).toThrow(/airplane/);
    expect(() => assertAirplaneAllowed(true, "http://localhost:1234/v1", "openai-compatible")).not.toThrow();
  });
});

describe("undo + fork + ledger", () => {
  it("undo restores a journaled write", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const j = new ExecutionJournal(db);
    const runId = j.createRun("s1");
    const path = join(dir, "f.txt");
    await writeFile(path, "new", "utf8");
    const step = j.beginStep(runId, "s1", { kind: "write_file", idemKey: "w1", payload: { path, content: "new" } });
    j.completeStep(step.id, { ok: 1 }, { kind: "file_write", path, prior: "old" });
    const result = await undoLast(j, "s1");
    expect(result.reverted.length).toBe(1);
    expect(await Bun.file(path).text()).toBe("old");
  });

  it("fork copies parent events into a child session", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const store = new SessionStore(db);
    const log = new SessionLog(dir, store);
    const projectId = store.upsertProject(dir);
    store.createSession({ id: "parent", projectId });
    const handle = await log.open("parent");
    await log.append(handle, { type: "message", role: "user", content: "hello" });
    const forked = await forkSession(log, store, { parentId: "parent", cwd: dir, label: "try-b" });
    const child = await log.readAll(forked.id);
    expect(child.some((e) => e.type === "message" && (e as { content: string }).content === "hello")).toBe(true);
    expect(child.some((e) => e.type === "branch")).toBe(true);
    expect(store.getSession(forked.id)?.parent_id).toBe("parent");
    const empty = await forkSession(log, store, { parentId: "parent", cwd: dir, upToSeq: 0 });
    expect((await log.readAll(empty.id)).map((event) => event.type)).toEqual(["branch"]);
    await expect(forkSession(log, store, { parentId: "parent", cwd: dir, upToSeq: 4 })).rejects.toThrow("outside this session");
  });

  it("records and reverses ledger decisions", () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const ledger = new DecisionLedger(db);
    const row = ledger.record({ sessionId: "s1", kind: "assumption", summary: "use bun" });
    const rev = ledger.reverse(row.id);
    expect(rev?.kind).toBe("reversal");
    expect(ledger.list("s1").length).toBe(2);
  });
});

describe("skills + skillforge", () => {
  it("loads SKILL.md and proposes repeated workflows", async () => {
    const skillDir = join(dir, ".h", "skills", "demo");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\n\nDo the thing.\n");
    const skills = loadSkills(dir);
    expect(skills.some((s) => s.name === "demo")).toBe(true);
    expect(skillsPromptSection(skills).length).toBeLessThan(4000);

    const events: SessionEvent[] = [];
    const pushTurn = (seq: number) => {
      events.push({ type: "message", role: "tool", seq, ts: 0, content: [{ toolCallId: "a", toolName: "read", text: "x" }] } as SessionEvent);
      events.push({ type: "message", role: "tool", seq: seq + 1, ts: 0, content: [{ toolCallId: "b", toolName: "edit", text: "y" }] } as SessionEvent);
      events.push({ type: "message", role: "user", seq: seq + 2, ts: 0, content: "again" } as SessionEvent);
    };
    pushTurn(1);
    pushTurn(4);
    const proposals = proposeSkills(events, 2);
    expect(proposals.length).toBeGreaterThan(0);
    expect(proposals[0].sequence).toEqual(["read", "edit"]);
  });
});
