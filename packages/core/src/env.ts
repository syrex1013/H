import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Resolve the harness data directory:
 * 1. $H_DATA_DIR if set (tests use a tmpdir),
 * 2. $H_PROJECT_DATA_DIR/.h if a project-local flag file exists,
 * 3. ~/.h (global default).
 */
export function resolveDataDir(cwd: string = process.cwd()): string {
  if (process.env.H_DATA_DIR) return process.env.H_DATA_DIR;
  return join(homedir(), ".h");
}

export function sessionsDir(dataDir: string): string {
  return join(dataDir, "sessions");
}
