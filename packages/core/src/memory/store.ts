import type { Database } from "bun:sqlite";

export type ObservationKind = "fact" | "decision" | "preference" | "constraint" | "pattern";

export interface ObservationRow {
  id: string;
  session_id: string;
  ts: number;
  kind: string;
  title: string;
  body: string;
  meta_json: string;
  embedding_json: string | null;
}

export interface RememberInput {
  kind: ObservationKind;
  title: string;
  body?: string;
  meta?: Record<string, unknown>;
  embedding?: number[] | null;
}

export interface Recalled extends ObservationRow {
  score: number;
}

const STOP = new Set("the a an and or of to in for with on at by is are was were be been this that it its as from you your we our i they their not no yes do does did can will would should could about into over under more most other such only own same than then them these there those when where which while who whom why how what".split(" "));

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Observational memory store: append-only facts, decisions, preferences extracted from sessions. */
export class ObservationStore {
  constructor(private db: Database) {}

  remember(sessionId: string, input: RememberInput): ObservationRow {
    const id = `obs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.db
      .query(
        `INSERT INTO observations (id, session_id, ts, kind, title, body, meta_json, embedding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        Date.now(),
        input.kind,
        input.title,
        input.body ?? "",
        JSON.stringify(input.meta ?? {}),
        input.embedding ? JSON.stringify(input.embedding) : null,
      );
    return this.get(id)!;
  }

  get(id: string): ObservationRow | undefined {
    return this.db.query<ObservationRow, [string]>("SELECT * FROM observations WHERE id = ?").get(id) ?? undefined;
  }

  list(limit = 200, offset = 0): ObservationRow[] {
    return this.db
      .query<ObservationRow, [number, number]>("SELECT * FROM observations ORDER BY ts DESC LIMIT ? OFFSET ?")
      .all(limit, offset);
  }

  forSession(sessionId: string, limit = 200): ObservationRow[] {
    return this.db
      .query<ObservationRow, [string, number]>("SELECT * FROM observations WHERE session_id = ? ORDER BY ts DESC LIMIT ?")
      .all(sessionId, limit);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM observations WHERE id = ?").run(id);
  }

  /** Keyword-based recall (BM25-lite): scans all observations. Returns up to k rows with scores. */
  recallKeyword(query: string, k = 8, sessionId?: string): Recalled[] {
    const q = tokenize(query);
    if (q.length === 0) return [];
    const rows = sessionId ? this.forSession(sessionId, 1000) : this.list(1000);
    const out: Recalled[] = [];
    for (const row of rows) {
      const bag = new Set(tokenize(`${row.title} ${row.body}`));
      let score = 0;
      for (const t of q) {
        if (bag.has(t)) score += 1;
        else if ([...bag].some((b) => b.startsWith(t) || t.startsWith(b))) score += 0.4;
      }
      if (score > 0) out.push({ ...row, score });
    }
    out.sort((a, b) => b.score - a.score || b.ts - a.ts);
    return out.slice(0, k);
  }

  /** Vector recall using stored embeddings; rows without embeddings score 0. */
  recallVector(queryEmbedding: number[], k = 8, sessionId?: string): Recalled[] {
    const rows = sessionId ? this.forSession(sessionId, 1000) : this.list(1000);
    const out: Recalled[] = rows
      .filter((r) => r.embedding_json)
      .map((r) => ({ ...r, score: cosine(queryEmbedding, JSON.parse(r.embedding_json as string)) }))
      .filter((r) => r.score > 0.05);
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  }

  /** Drop near-duplicate observations (same title+body tokens over 0.9 overlap). Returns removed ids. */
  consolidate(): string[] {
    const rows = this.list(1000);
    const removed: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        if (removed.includes(rows[j].id)) continue;
        const a = new Set(tokenize(`${rows[i].title} ${rows[i].body}`));
        const b = new Set(tokenize(`${rows[j].title} ${rows[j].body}`));
        if (a.size === 0 || b.size === 0) continue;
        let overlap = 0;
        for (const t of a) if (b.has(t)) overlap += 1;
        const jacc = overlap / (a.size + b.size - overlap);
        if (jacc > 0.9) {
          removed.push(rows[j].id);
          this.remove(rows[j].id);
        }
      }
    }
    return removed;
  }
}
