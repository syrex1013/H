import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, migrate } from "../src/store/db.ts";
import { SessionStore } from "../src/store/sessions.ts";
import { SessionLog } from "../src/session/store.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-session-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("SessionLog", () => {
  it("appends and reads events with monotonic seq", async () => {
    const db = openDatabase(join(dir, "h.db"));
    migrate(db);
    const log = new SessionLog(dir, new SessionStore(db));
    const handle = await log.open("sX");
    const a = await log.append(handle, { type: "message", role: "user", content: "one" });
    const b = await log.append(handle, { type: "message", role: "assistant", content: "two" });
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    const events = await log.readAll("sX");
    expect(events.length).toBe(2);
    expect((events[0] as { content: string }).content).toBe("one");
  });

  it("tolerates a torn tail write", async () => {
    const db = openDatabase(join(dir, "h2.db"));
    migrate(db);
    const log = new SessionLog(dir, new SessionStore(db));
    const handle = await log.open("sY");
    await log.append(handle, { type: "message", role: "user", content: "good" });
    // simulate a torn write: partial JSON line appended by a killed process
    await appendFile(handle.file, '{"type":"message","role":"user","content":{"trun', "utf8");
    const events = await log.readAll("sY");
    expect(events.length).toBe(1);
    expect((events[0] as { content: string }).content).toBe("good");
  });

  it("serializes simultaneous pins and tool writes, and replays removals by sequence", async () => {
    const db = openDatabase(join(dir, "pins.db"));
    migrate(db);
    const log = new SessionLog(dir, new SessionStore(db));
    const handle = await log.open("pins");
    const batch = await Promise.all([
      log.append(handle, { type: "pin", text: "First" }),
      log.append(handle, { type: "message", role: "tool", content: [] }),
      log.append(handle, { type: "pin", text: "Keep API stable" }),
    ]);
    expect(batch.map((e) => e.seq)).toEqual([1, 2, 3]);
    await log.append(handle, { type: "unpin", pinSeq: batch[0].seq });
    await expect(log.append(handle, { type: "pin", text: "x".repeat(3000) })).rejects.toThrow("context allowance");
    const fresh = await log.open("pins");
    expect(fresh.seq).toBe(4);
    expect([...fresh.pins]).toEqual([[3, "Keep API stable"]]);
  });
});
