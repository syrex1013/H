import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, migrate } from "../src/store/db.ts";
import { ObservationStore } from "../src/memory/store.ts";
import { HeuristicExtractor } from "../src/memory/extract.ts";
import type { SessionEvent } from "../src/session/events.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-mem-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function store(): ObservationStore {
  const db = openDatabase(join(dir, "h.db"));
  migrate(db);
  return new ObservationStore(db);
}

describe("ObservationStore", () => {
  it("remember + recallKeyword scores by term overlap", async () => {
    const s = store();
    s.remember("s1", { kind: "decision", title: "Use Bun for the build", body: "chose bun workspaces over npm" });
    s.remember("s1", { kind: "fact", title: "Database is SQLite WAL", body: "bun:sqlite with WAL mode" });
    const hits = s.recallKeyword("bun build", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].title).toContain("Bun");
  });

  it("consolidate removes near-duplicates", () => {
    const s = store();
    s.remember("s1", { kind: "fact", title: "The API uses REST", body: "the api uses rest with json" });
    s.remember("s1", { kind: "fact", title: "The api uses rest", body: "the api uses rest with json!" });
    s.remember("s1", { kind: "fact", title: "Unrelated note", body: "completely different content here" });
    const removed = s.consolidate();
    expect(removed.length).toBe(1);
    expect(s.list().length).toBe(2);
  });

  it("respects kind values", () => {
    const s = store();
    s.remember("s1", { kind: "preference", title: "tabs over spaces" });
    expect(s.list()[0].kind).toBe("preference");
  });
});

describe("HeuristicExtractor", () => {
  it("extracts preference, decision, and tool facts", async () => {
    const events: SessionEvent[] = [
      { type: "message", role: "user", content: "Remember that we prefer Bun test", seq: 1, ts: 0 } as SessionEvent,
      {
        type: "message",
        role: "tool",
        content: [{ toolCallId: "c1", toolName: "bash", text: "3 passed", isError: false }],
        seq: 2,
        ts: 0,
      } as SessionEvent,
      {
        type: "message",
        role: "assistant",
        content: "We decided to use the fake model",
        seq: 3,
        ts: 0,
      } as SessionEvent,
    ];
    const ex = new HeuristicExtractor();
    const out = await ex.observe(events, "s1");
    const kinds = out.map((o) => o.kind);
    expect(kinds).toContain("preference");
    expect(kinds).toContain("decision");
    expect(out.some((o) => o.kind === "fact" && o.meta?.source === "tool")).toBe(true);
  });
});
