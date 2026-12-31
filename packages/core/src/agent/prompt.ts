import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findProjectDir, loadConfig } from "../config/index.ts";

const VERSION = "0.1.0";

const MEMORY_FILES = ["CLAUDE.md", "AGENTS.md", ".h/H.md", ".claude/CLAUDE.md"];

export function loadProjectMemory(cwd: string): string {
  const root = findProjectDir(cwd);
  const chunks: string[] = [];
  for (const rel of MEMORY_FILES) {
    const path = join(root, rel);
    if (!existsSync(path)) continue;
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text) chunks.push(`## ${rel}\n${text.slice(0, 12_000)}`);
    } catch {
      // ignore unreadable memory files
    }
  }
  return chunks.join("\n\n");
}

export function buildSystemPrompt(cfg: Awaited<ReturnType<typeof loadConfig>>, cwd: string, extraSections: string[] = []): string {
  const parts: string[] = [];
  parts.push(`You are H, a local coding harness (v${VERSION}), with Claude Code-compatible tools.`);
  parts.push(`You operate on the project at ${cwd}. Use tools to inspect, edit, and verify code. Do not invent file contents.`);
  parts.push(`Tools: read, write, edit, bash, bashoutput, killshell, grep, glob, ls, todo, task, skill, webfetch, websearch, askuserquestion, enterplanmode, exitplanmode, notebookedit.
Claude aliases (Read, Write, Bash, …) map to the same tools.
- Prefer read/grep/glob/ls over bash for inspection.
- Read a file before editing it. Use edit for small changes; write for new files.
- After code changes, run the relevant tests or the program with Bash.
- Run scripts with the interpreter (python3 file.py, bun file.ts). Do not execute source files directly unless they are already executable.
- Load a matching Skill before specialized work.
- Keep going until the user's request is done. Then summarize what changed.`);
  if (cfg.approval.mode === "plan") {
    parts.push("PLAN MODE: You may only use read-only tools. Do not modify files; describe the change plan instead.");
  } else if (cfg.approval.mode === "default") {
    parts.push("Mutating tools may require user approval. If a tool is denied, explain and continue with allowed tools.");
  }
  if (cfg.sandbox.mode === "native") {
    parts.push(`Commands run in a local sandbox with a ${Math.round(cfg.sandbox.bashTimeoutMs / 1000)}s timeout.`);
  }
  const memory = loadProjectMemory(cwd);
  if (memory) parts.push(memory);
  parts.push(...extraSections);
  return parts.join("\n\n");
}
