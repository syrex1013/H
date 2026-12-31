import type { Database } from "bun:sqlite";
import { join } from "node:path";

export interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  parent_id: string | null;
  branch_label: string | null;
  model: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  meta_json: string;
}

export class SessionStore {
  constructor(private db: Database) {}

  upsertProject(path: string): string {
    const abs = path;
    this.db.run("INSERT INTO projects (id, path, created_at) VALUES (?, ?, ?) ON CONFLICT(path) DO NOTHING", [
      `p_${abs.length}_${abs.replace(/[^a-zA-Z0-9]/g, "_").slice(-40)}`,
      abs,
      Date.now(),
    ]);
    const row = this.db.query<{ id: string }, [string]>("SELECT id FROM projects WHERE path = ?").get(abs);
    if (!row) throw new Error(`project row missing for ${abs}`);
    return row.id;
  }

  createSession(opts: { id: string; projectId: string; title?: string; parentId?: string; branchLabel?: string; model?: string; meta?: Record<string, unknown> }): SessionRow {
    const now = Date.now();
    this.db.run(
      `INSERT INTO sessions (id, project_id, title, parent_id, branch_label, model, status, created_at, updated_at, meta_json)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      [
        opts.id,
        opts.projectId,
        opts.title ?? "",
        opts.parentId ?? null,
        opts.branchLabel ?? null,
        opts.model ?? null,
        now,
        now,
        JSON.stringify(opts.meta ?? {}),
      ],
    );
    return this.getSession(opts.id)!;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id) ?? undefined;
  }

  listSessions(projectId?: string, limit = 50): SessionRow[] {
    if (projectId) {
      return this.db
        .query<SessionRow, [string, number]>("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?")
        .all(projectId, limit);
    }
    return this.db.query<SessionRow, [number]>("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?").all(limit);
  }

  updateSession(id: string, patch: Partial<Pick<SessionRow, "title" | "model" | "status" | "meta_json" | "branch_label">>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const key of ["title", "model", "status", "meta_json", "branch_label"] as const) {
      if (patch[key] !== undefined) {
        sets.push(`${key} = ?`);
        vals.push(patch[key]);
      }
    }
    if (sets.length === 0) return;
    sets.push("updated_at = ?");
    vals.push(Date.now());
    vals.push(id);
    this.db.run(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`, vals as (string | number | null)[]);
  }

  touchSession(id: string): void {
    this.db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", [Date.now(), id]);
  }
}

export function defaultDbPath(dataDir: string): string {
  return join(dataDir, "h.db");
}
