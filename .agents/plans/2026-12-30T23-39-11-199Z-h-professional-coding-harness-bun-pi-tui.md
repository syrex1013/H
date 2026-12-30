# H — Professional Coding Harness

## 1. Goal & Assumptions

Build a professional, local-first coding harness (working name **H**, binary `h`) that matches pi/Codex-class speed and interaction style, with mastracode-class per-project persistent memory, and the full requested feature set:

- Autonomous long-horizon execution (goal loop: plan → implement → verify → review)
- Dynamic parallel subagents
- Persistent + episodic + working memory with observational memory and intelligent context compression (no naive compaction loss)
- OpenAI-compatible provider support incl. local models (Ollama/LM Studio/vLLM), plus Anthropic/Google
- Automatic model routing + fallback, token & cost optimization
- MCP, skills, hooks, plugins
- Plan/implement/test/independent-verification workflow
- CLI (headless/one-shot), TUI (interactive), WebUI
- Session recovery, checkpointing (file undo), resumable runs
- Configurable sandboxing and permission system
- Full test/typecheck/verification discipline

**Assumptions**
- Single-user, local-first tool (no server dependency required to run; WebUI is optional local server).
- Stack chosen by user: **TypeScript + Bun + @mariozechner/pi-tui** (pi's own TUI library), Vercel AI SDK, Hono+React WebUI.
- Greenfield: `/Users/adrian/Projects/H` is empty (only `.pi/todos/`).

## 2. Key Findings

- **Prior art in user's projects** (informative, not to be reused wholesale):
  - `~/Projects/harness2` — Restate+Postgres mission platform (too heavy, server-based).
  - `~/Projects/nullharness` — Ink-based interactive TUI harness (Ink adds reconciler overhead for high-frequency streaming; pi-tui is purpose-built).
- **pi itself** is installed locally (`~/.local/lib/node_modules/@earendil-works/pi-coding-agent`) — Node ESM, custom bun-compiled binary, vitest, `.pi/` config dir with sessions/skills/extensions. Style reference for CLI ergonomics.
- **Mastra Code** (the explicit reference for persistent memory) architecture: `pi-tui` TUI → AgentController → Agent → LibSQL storage, with **observational memory** (observations generated from conversation, reflected/consolidated, recalled across threads of the same project). Confirms both the memory design and that pi-tui is production-proven for this exact use.
- Library availability verified on npm (2026-12-30): `@mariozechner/pi-tui@0.73.1`, `ai@7.1.23`, `@ai-sdk/openai-compatible@3.0.112`, `@modelcontextprotocol/sdk@1.32.3`, `zod@4.6.7`, `hono@5.0.7`, `@libsql/client@0.18.0` (not needed — bun:sqlite).
- Environment rule: builds/tests must run in **Boat sandboxes**, never this machine (AGENTS.md). Plan's verification uses `boat run --push . -- bun test` etc.

## 3. Architecture & Package Layout

Bun workspaces monorepo:

```
H/
├── package.json                  # workspaces: packages/*, scripts: dev/test/typecheck
├── bunfig.toml  tsconfig.json  README.md  .gitignore
├── packages/
│   ├── core/                     # @h/core — the agent engine (no TUI imports)
│   │   └── src/
│   │       ├── config/           # zod schemas, layered config (defaults → user → project → env)
│   │       ├── providers/        # provider registry, AI SDK adapters, router, fallback, cost ledger
│   │       ├── agent/            # loop (streamText multi-step), event bus, run controller, abort
│   │       ├── tools/            # read, write, edit, bash, grep, glob, ls, todo, task, mcp-b
│   │       ├── approval/         # permission engine: modes + rules + prompt protocol
│   │   │   ├── sandbox/          # exec adapters: process | docker | (later bwrap)
│   │       ├── memory/           # long-term/episodic/working, embeddings, recall, observer
│   │       ├── context/          # token ledger, compaction, observational-memory injection
│   │       ├── session/          # SQLite index + JSONL event log, resume, checkpoint/undo
│   │       ├── mcp/              # MCP client, server lifecycle, tool bridging
│   │       ├── skills/           # SKILL.md discovery/load
│   │       ├── hooks/            # lifecycle hook registry (config + plugin)
│   │       ├── plugins/          # plugin loader + public plugin API
│   │       └── index.ts          # public API: createHarness(), RunOptions…
│   ├── cli/                      # @h/cli — bin `h`; argparse; headless -p mode; subcommands
│   ├── tui/                      # @h/tui — pi-tui app: chat, overlays, slash commands, themes
│   └── web/                      # @h/web — Hono server (SSE) + React/Vite client
```

Subpath exports from `@h/core`: `@h/core` (high-level API), `@h/core/schemas` (zod), `@h/core/plugins` (plugin API types).

### Data model (SQLite via `bun:sqlite`, WAL, single DB at OS app-data dir)

```sql
projects(id INTEGER PK, key TEXT UNIQUE,       -- hash of cwd | git-remote
         path TEXT, git_remote TEXT, created_at)
sessions(id TEXT PK, project_id INT, title, model, mode, status,  -- status: active|done|crashed
         tokens_in INT, tokens_out INT, cache_reads INT, cost_usd REAL,
         created_at, updated_at)
observations(id INTEGER PK, project_id INT, session_id TEXT NULL,
             kind TEXT,          -- observation|decision|summary|reflection
             content TEXT, tokens INT, embedding BLOB, metadata_json TEXT,
             created_at, superseded_by INT NULL)
usage(id INTEGER PK, session_id TEXT, model TEXT, provider TEXT,
      prompt_tokens INT, completion_tokens INT, cache_tokens INT,
      cost_usd REAL, created_at)
```

Session transcripts: `<dataDir>/sessions/<id>.jsonl` — append-only events (`message`, `tool_result`, `checkpoint`, `compaction`, `observation`); SQLite holds the index. Crash recovery: tail events after last complete step are replayed/marked interrupted.

### Config layers

`~/.h/config.json` (user) ← `<project>/.h/config.json` (project) ← env overrides. `.h/` also holds project-local skills/plans; memory DB is global but project-keyed. `h.json`/config schema keys: `providers`, `models` (route tiers: `main`/`fast`/`embed`), `routing.fallbacks[]`, `approval` (mode + rules), `sandbox` (adapter, docker image, network), `mcpServers`, `hooks`, `plugins`, `skills.paths`, `memory` (observer model, recall k, consolidation), `budgets` (per-session $ / token caps), `ui.theme`.

## 4. Core Design (key seams)

```ts
// Agent (core/agent)
interface AgentService {
  run(input: RunInput, opts?: RunOptions): AsyncIterable<AgentEvent>;
  // AgentEvent = text-delta | tool-call | tool-result | approval-request
  //            | session-meta | usage | compaction | done | error
}
interface RunInput { prompt: string; sessionId?: string; resume?: boolean;
                    model?: string; tools?: string[]; maxSteps?: number; budget?: Budget; }
```

- **Loop**: `ai` SDK `streamText` + tool exec via a `Tool` registry; zod-validated args; per-tool `readOnly` flag; approval gate before side effects; structured retries (schema-repair loop for local models with weak function calling).
- **Tools (v1)**: `read`, `write`, `edit` (search/replace w/ diff feedback), `bash` (sandbox adapter + timeout + output cap), `grep` (uses `rg` binary if present, JS fallback), `glob`, `ls`, `todo` (plan tracker), `task` (subagent spawn).
- **Subagents**: `task` tool spawns `h --headless --task` child processes (JSONL over stdio), parallel by default with concurrency cap and per-child model/tool scope; parent receives final result + usage. Isolation: same-cwd (default) or worktree for git writers.
- **Routing/fallback** (`providers/router.ts`): intents `main | fast | embed | reviewer`. Config chain, e.g. `main: [openrouter/x, ollama-local/y]`; on transport/tool error or 429 → next; classified retries; all calls flow through the **cost ledger**.
- **Memory**:
  - Working: in-session scratchpad (`todo` tool + `H.md`-style notes).
  - Episodic: session log (already persisted) + auto session summary.
  - Long-term (mastracode-style observational memory): observer model (`fast` tier) generates observations after turns; consolidation pass dedups/supersedes; recall = embedding similarity (cosine over stored vectors; provider-agnostic `EmbeddingProvider`) + recency/importance ranking; injected into system context.
- **Context compression**: token ledger watches context share; above threshold → structured compaction (summarize older messages into `goal/decisions/files/next-steps` block via `fast` model, keep tail verbatim) rather than truncation; memories re-injected post-compaction.
- **Hooks**: events `session:start|end`, `turn:start|end`, `model:before|after`, `tool:before|after`, `compact:before|after`. Config hooks = shell commands with stdin/exit-code contract; plugin hooks = JS.
- **Permissions**: modes `default` (ask on non-read-only), `acceptEdits`, `plan` (read-only + todo), `bypass`. Rules: allow/deny/ask with tool + JSONPath-ish arg matchers (path globs, bash prefixes).
- **Checkpoints**: before first write/edit to a file, store reverse diff (`<dataDir>/checkpoints/`); `undo` reverts file(s) and message tail (`/undo` in TUI, `h undo` in CLI).

## 5. Implementation Phases

Each phase ends with typecheck + green tests in a Boat sandbox (`boat run --push . -- bun typecheck && bun test`) and a reviewed diff.

**Phase 0 — Scaffold**: monorepo, tsconfig strict, bunfig, scripts, README, plugin/skill dir conventions.

**Phase 1 — Core engine + headless CLI** (first usable harness)
- Config layering (zod), provider registry + `@ai-sdk/openai-compatible` (+ anthropic/google adapters), model routing + fallback, usage/cost ledger.
- Agent loop with streaming events; tools read/write/edit/bash/grep/glob/ls with sandbox + approval hooks (default mode works).
- Session persistence (SQLite + JSONL), `h -p "prompt"` headless with `--json` NDJSON stream, `--continue`, `--resume`, stdin pipe.

**Phase 2 — TUI (pi-tui)**
- Chat REPL: streaming markdown, tool-call blocks (collapsible, args/diffs), approval overlays, editor with slash-command autocomplete, themes (pi-style).
- Session picker/resume; `/model`, `/provider`, `/cost`, `/tools`, `/memory`, `/compact`, `/undo`, `/plan`, `/help`.
- File checkpoints + undo; `Esc` interrupts (abort propagation to provider call).

**Phase 3 — Memory + context compression**
- Observer pipeline (post-turn, async), consolidation, embeddings + recall, memory CLI/TUI commands (`/memory` browser).
- Compaction with structured summaries; per-session budget enforcement; `/cost` report.

**Phase 4 — Subagents + long-horizon autonomy**
- `task` tool, parallel children, concurrency caps, progress relay into parent context.
- Planning flow: plan file (`.h/plans/`), `todo` tool tracker, implement → test → **independent verifier subagent** → revise loop; goal-loop runner (`h --goal`, long-horizon, resumable, budget-capped).

**Phase 5 — Extension surface**
- MCP client (stdio + http) with tool namespacing and per-server allow; `h mcp` management.
- Skills (SKILL.md, layered dirs), hooks (config + API), plugins (activate(api) — register tools/commands/providers/hooks/skills).
- Sandbox adapters: `process` (default), `docker` (exec, mounts, network policy), permission-rule engine over everything.

**Phase 6 — WebUI + packaging**
- `h serve`: Hono API (SSE events), React/Vite UI: sessions, chat, approvals, cost dashboard. Local token auth.
- npm distribution (`h` bin) + `bun build --compile` single binary; docs.

## 6. Verification Plan

- **Unit**: bun test per package; fake provider (scripted model responses) for loop/tools/approval/compaction tests; tmpdir SQLite/JSONL repos.
- **Typecheck**: `tsc --noEmit` per package (strict).
- **E2E**: headless runs against fixture projects (`h -p "add a failing test then fix it"` style scenarios with a fake provider) asserting tool calls, session recovery after SIGKILL mid-run, undo correctness, compaction behavior (token accounting), memory recall relevance.
- **TUI**: pi-tui render snapshots where feasible + manual scripts; WebUI API e2e via Hono `app.request`.
- All builds/tests execute in Boat sandboxes per AGENTS.md (never on this machine).

## 7. Risks & Mitigations

- **pi-tui is 0.x** → pin exact version behind a thin `@h/tui` adapter; isolate breaking changes.
- **Local models with weak tool-calling** → strict zod repair loop; degrade to `--plan`-friendly behavior; tool-support feature detection.
- **Single-binary + native deps** → only pure-JS deps + `bun:sqlite`; no native modules in core.
- **Scope volume** (12+ subsystems) → phased, independently verifiable phases; each lands usable functionality; parallelizable module work delegated to subagents where tasks are disjoint.
- **Cost unbounded autonomy** → hard budget caps abort runs; verifier gates before applying risky changes.

## 8. Open Questions (non-blocking; defaults chosen)

- Final name/binary: working title **H**/`h` (trivially renamable later).
- License: none chosen yet (will add MIT unless user prefers otherwise).
- Default embedding source for memory recall: local Ollama if configured, else deterministic lexical fallback (no external calls without config).

## 9. Rejected Alternatives

- **Restate/Postgres durability stack** (harness2-style): requires infra services; wrong fit for a fast local harness; SQLite + resumable sessions suffice.
- **Ink/React TUI** (nullharness-style): reconciler overhead under high-frequency streaming; heavier runtime; pi-tui is the exact library used by pi and mastracode.
- **Rust/Go core**: best perf but materially slower to reach the full feature list; loses React/web reuse; chosen stack (Bun) already compiles to a native binary.
- **LangChain/Mastra framework adoption**: powerful but locks the core loop into framework abstractions; a thin Vercel-AI-SDK-based loop keeps control of routing, fallback, and cost accounting.
