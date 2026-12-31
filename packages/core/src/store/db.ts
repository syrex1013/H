import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const MIGRATIONS: string[] = [
  // 1: initial schema
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY,
     path TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS sessions (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id),
     title TEXT NOT NULL DEFAULT '',
     parent_id TEXT,
     branch_label TEXT,
     model TEXT,
     status TEXT NOT NULL DEFAULT 'active',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     meta_json TEXT NOT NULL DEFAULT '{}'
   );
   CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at DESC);
   CREATE TABLE IF NOT EXISTS observations (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     ts INTEGER NOT NULL,
     kind TEXT NOT NULL,
     title TEXT NOT NULL,
     body TEXT NOT NULL DEFAULT '',
     meta_json TEXT NOT NULL DEFAULT '{}',
     embedding_json TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_observations_session ON observations(session_id, ts);
   CREATE TABLE IF NOT EXISTS usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     ts INTEGER NOT NULL,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens INTEGER,
     cache_write_tokens INTEGER,
     cost_usd REAL NOT NULL DEFAULT 0,
     meta_json TEXT NOT NULL DEFAULT '{}'
   );
   CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id, ts);
   CREATE TABLE IF NOT EXISTS decisions (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     ts INTEGER NOT NULL,
     kind TEXT NOT NULL,
     summary TEXT NOT NULL,
     rationale TEXT NOT NULL DEFAULT '',
     alternatives_json TEXT NOT NULL DEFAULT '[]',
     reversible INTEGER NOT NULL DEFAULT 1,
     undo_state_json TEXT
   );
   CREATE TABLE IF NOT EXISTS runs (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'agent',
     status TEXT NOT NULL DEFAULT 'running',
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     meta_json TEXT NOT NULL DEFAULT '{}'
   );
   CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, started_at DESC);
   CREATE TABLE IF NOT EXISTS journal_steps (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL REFERENCES runs(id),
     session_id TEXT NOT NULL,
     step_no INTEGER NOT NULL,
     kind TEXT NOT NULL,
     idem_key TEXT NOT NULL,
     payload_json TEXT NOT NULL DEFAULT '{}',
     result_json TEXT,
     undo_json TEXT,
     status TEXT NOT NULL DEFAULT 'running',
     error TEXT,
     started_at INTEGER NOT NULL,
     finished_at INTEGER,
     attempt INTEGER NOT NULL DEFAULT 1,
     UNIQUE(run_id, idem_key, attempt)
   );
   CREATE INDEX IF NOT EXISTS idx_journal_steps_run ON journal_steps(run_id, step_no);
   CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
];

export interface OpenOptions {
  create?: boolean;
}

/** Open (and lazily migrate) the harness database. */
export function openDatabase(path: string, opts: OpenOptions = {}): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: opts.create ?? true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  const row = db.query<{ v: number }, []>("SELECT COALESCE(MAX(version), 0) AS v FROM migrations").get();
  let version = row?.v ?? 0;
  for (const migration of MIGRATIONS) {
    version += 1;
    db.transaction(() => {
      db.exec(migration);
      db.run("INSERT INTO migrations (version, applied_at) VALUES (?, ?)", [version, Date.now()]);
    })();
  }
}

export function getMeta(db: Database, key: string): string | undefined {
  return db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
}

export function setMeta(db: Database, key: string, value: string): void {
  db.run(
    `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}
