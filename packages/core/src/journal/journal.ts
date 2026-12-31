import type { Database } from "bun:sqlite";

export type RunStatus = "running" | "completed" | "failed" | "interrupted";
export type StepStatus = "running" | "done" | "failed";

export interface JournalStepRow {
  id: number;
  run_id: string;
  session_id: string;
  step_no: number;
  kind: string;
  idem_key: string;
  payload_json: string;
  result_json: string | null;
  undo_json: string | null;
  status: StepStatus;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  attempt: number;
}

export interface BeginStepInput {
  kind: string;
  /** Stable idempotency key, e.g. `write:/abs/path:<hash>` — unique per logical effect. */
  idemKey: string;
  payload?: unknown;
}

/**
 * Durable local execution journal (plan §5.4). Every mutating tool call is a
 * journaled step; resume reconciles steps that were in-flight when a process
 * died. Storage is SQLite; steps reference the session transcript.
 */
export class ExecutionJournal {
  constructor(private db: Database) {}

  createRun(sessionId: string, kind = "agent"): string {
    const id = `r_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    this.db.run(`INSERT INTO runs (id, session_id, kind, status, started_at, meta_json) VALUES (?, ?, ?, 'running', ?, '{}')`, [
      id,
      sessionId,
      kind,
      Date.now(),
    ]);
    return id;
  }

  finishRun(runId: string, status: Extract<RunStatus, "completed" | "failed" | "interrupted">): void {
    this.db.run(`UPDATE runs SET status = ?, ended_at = ? WHERE id = ?`, [status, Date.now(), runId]);
  }

  markInterruptedRuns(sessionId?: string): number {
    if (sessionId) {
      const r = this.db.run(`UPDATE runs SET status = 'interrupted', ended_at = ? WHERE status = 'running' AND session_id = ?`, [
        Date.now(),
        sessionId,
      ]);
      return r.changes;
    }
    const r = this.db.run(`UPDATE runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'`, [Date.now()]);
    return r.changes;
  }

  /** Steps of a previous run that were in-flight when the process died. */
  unfinishedSteps(runId: string): JournalStepRow[] {
    return this.db
      .query<JournalStepRow, [string]>("SELECT * FROM journal_steps WHERE run_id = ? AND status = 'running' ORDER BY step_no")
      .all(runId);
  }

  interruptedRunsForSession(sessionId: string): { id: string }[] {
    return this.db
      .query<{ id: string }, [string]>("SELECT id FROM runs WHERE session_id = ? AND status = 'interrupted' ORDER BY started_at DESC")
      .all(sessionId);
  }

  stepsForRun(runId: string): JournalStepRow[] {
    return this.db.query<JournalStepRow, [string]>("SELECT * FROM journal_steps WHERE run_id = ? ORDER BY step_no, id").all(runId);
  }

  undoableSteps(sessionId: string, limit = 20): JournalStepRow[] {
    return this.db
      .query<JournalStepRow, [string, number]>(
        "SELECT * FROM journal_steps WHERE session_id = ? AND status = 'done' AND undo_json IS NOT NULL ORDER BY id DESC LIMIT ?",
      )
      .all(sessionId, limit);
  }

  hasStep(sessionId: string, idemKey: string, status?: StepStatus): JournalStepRow | undefined {
    const row = this.db
      .query<JournalStepRow, [string, string]>(
        "SELECT * FROM journal_steps WHERE session_id = ? AND idem_key = ? ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId, idemKey);
    if (!row) return undefined;
    if (status && row.status !== status) return undefined;
    return row;
  }

  beginStep(runId: string, sessionId: string, step: BeginStepInput): JournalStepRow {
    const stepNo =
      (this.db.query<{ n: number | null }, [string]>("SELECT MAX(step_no) AS n FROM journal_steps WHERE run_id = ?").get(runId)?.n ?? 0) + 1;
    this.db.run(
      `INSERT INTO journal_steps (run_id, session_id, step_no, kind, idem_key, payload_json, status, started_at, attempt)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 1)
       ON CONFLICT(run_id, idem_key, attempt) DO UPDATE SET status = 'running', started_at = excluded.started_at`,
      [runId, sessionId, stepNo, step.kind, step.idemKey, JSON.stringify(step.payload ?? {}), Date.now()],
    );
    const row = this.db
      .query<JournalStepRow, [string, string]>("SELECT * FROM journal_steps WHERE run_id = ? AND idem_key = ? ORDER BY id DESC LIMIT 1")
      .get(runId, step.idemKey);
    if (!row) throw new Error("journal: step insert failed");
    return row;
  }

  completeStep(stepId: number, result: unknown, undo?: unknown): void {
    this.db.run(`UPDATE journal_steps SET status = 'done', result_json = ?, undo_json = ?, finished_at = ? WHERE id = ?`, [
      JSON.stringify(result ?? null),
      undo === undefined ? null : JSON.stringify(undo),
      Date.now(),
      stepId,
    ]);
  }

  failStep(stepId: number, error: string): void {
    this.db.run(`UPDATE journal_steps SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`, [error, Date.now(), stepId]);
  }
}
