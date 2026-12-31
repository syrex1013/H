import type { Database } from "bun:sqlite";
import { shortId } from "../util/id.ts";

export interface DecisionRow {
  id: string;
  session_id: string;
  ts: number;
  kind: string;
  summary: string;
  rationale: string;
  alternatives_json: string;
  reversible: number;
  undo_state_json: string | null;
}

export class DecisionLedger {
  constructor(private db: Database) {}

  record(input: {
    sessionId: string;
    kind: string;
    summary: string;
    rationale?: string;
    alternatives?: string[];
    reversible?: boolean;
    undo?: unknown;
  }): DecisionRow {
    const id = shortId("d", 6);
    this.db.run(
      `INSERT INTO decisions (id, session_id, ts, kind, summary, rationale, alternatives_json, reversible, undo_state_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.sessionId,
        Date.now(),
        input.kind,
        input.summary,
        input.rationale ?? "",
        JSON.stringify(input.alternatives ?? []),
        input.reversible === false ? 0 : 1,
        input.undo === undefined ? null : JSON.stringify(input.undo),
      ],
    );
    return this.get(id)!;
  }

  get(id: string): DecisionRow | undefined {
    return this.db.query<DecisionRow, [string]>("SELECT * FROM decisions WHERE id = ?").get(id) ?? undefined;
  }

  list(sessionId?: string, limit = 50): DecisionRow[] {
    if (sessionId) {
      return this.db
        .query<DecisionRow, [string, number]>("SELECT * FROM decisions WHERE session_id = ? ORDER BY ts DESC LIMIT ?")
        .all(sessionId, limit);
    }
    return this.db.query<DecisionRow, [number]>("SELECT * FROM decisions ORDER BY ts DESC LIMIT ?").all(limit);
  }

  reverse(id: string): DecisionRow | undefined {
    const row = this.get(id);
    if (!row) return undefined;
    return this.record({
      sessionId: row.session_id,
      kind: "reversal",
      summary: `overturned: ${row.summary}`,
      rationale: `reversed ${id}`,
      reversible: false,
    });
  }
}
