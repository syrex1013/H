import { open, type FileHandle } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionStore } from "../store/sessions.ts";
import type { SessionEvent } from "./events.ts";

export interface SessionHandle {
  id: string;
  /** Monotonic sequence for JSONL events (1-based). */
  seq: number;
  pins: Map<number, string>;
  file: string;
  store: SessionStore;
}

function updatePins(pins: Map<number, string>, event: SessionEvent) {
  if (event.type === "pin" && typeof event.text === "string") pins.set(event.seq, event.text);
  if (event.type === "unpin") pins.delete(event.pinSeq);
}

export function pinnedInstructions(session: SessionHandle) {
  if (!session.pins.size) return "";
  return "\n\nPinned user instructions for this session:\n" + [...session.pins.values()].map((text) => "- " + text).join("\n");
}

/**
 * JSONL-backed session store. One file per session at
 * <dataDir>/sessions/<id>.jsonl; every append is fsynced so the transcript
 * survives SIGKILL at any point.
 */
export class SessionLog {
  private readonly pending = new WeakMap<SessionHandle, Promise<void>>();

  constructor(
    readonly dataDir: string,
    readonly store: SessionStore,
  ) {}

  sessionPath(id: string): string {
    return join(this.dataDir, "sessions", `${id}.jsonl`);
  }

  async open(id: string): Promise<SessionHandle> {
    const file = this.sessionPath(id);
    const events = await this.readAll(id);
    const pins = new Map<number, string>();
    for (const event of events) updatePins(pins, event);
    return {
      id,
      pins,
      seq: events.length,
      file,
      store: this.store,
    };
  }

  async readAll(id: string): Promise<SessionEvent[]> {
    const path = this.sessionPath(id);
    const Bun_ = await import("node:fs/promises");
    let text: string;
    try {
      text = await Bun_.default.readFile(path, "utf8");
    } catch {
      return [];
    }
    const events: SessionEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // tolerate torn tail writes: stop at first unparsable trailing record
        break;
      }
    }
    return events;
  }

  async append(session: SessionHandle, event: { type: SessionEvent["type"]; ts?: number } & Record<string, unknown>): Promise<SessionEvent> {
    // Live pins and concurrent tools can finish during the same fsync.
    const prior = this.pending.get(session);
    const done = Promise.withResolvers<void>();
    this.pending.set(session, done.promise);
    try {
      if (prior) await prior;
      const full = { ...event, seq: session.seq + 1, ts: event.ts ?? Date.now() } as SessionEvent;
      if (full.type === "pin") {
        if (!full.text.trim()) throw new Error("Enter an instruction to pin.");
        if (pinnedInstructions(session).length + full.text.length > 2400) {
          throw new Error("Pinned instructions exceed the context allowance. Shorten this pin or remove one in /pins.");
        }
      }
      await this.writeLine(session.file, full);
      session.seq = full.seq;
      updatePins(session.pins, full);
      session.store.touchSession(session.id);
      return full;
    } finally {
      done.resolve();
    }
  }

  private async writeLine(file: string, obj: unknown): Promise<void> {
    const dir = file.slice(0, file.lastIndexOf("/"));
    await mkdir(dir, { recursive: true });
    const handle: FileHandle = await open(file, "a");
    try {
      await handle.write(`${JSON.stringify(obj)}\n`, null, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
