# H — Professional Coding Harness

## 1. Goal & Assumptions

Build a professional, local-first coding harness (working name **H**, binary `h`) that matches pi/Codex-class speed and interaction style, with mastracode-class per-project persistent memory, and the full requested feature set:

- Autonomous long-horizon execution (goal loop: plan → implement → verify → review)
- Dynamic parallel subagents
- Persistent + episodic + working memory with observational memory and intelligent context compression
- OpenAI-compatible provider support incl. local models (Ollama/LM Studio/vLLM), plus Anthropic/Google
- Automatic model routing + fallback, token & cost optimization
- MCP, skills, hooks, plugins
- Plan/implement/test/independent-verification workflow
- CLI (headless/one-shot), TUI (interactive), WebUI
- Session recovery, checkpointing (file undo), resumable runs
- Configurable sandboxing and permission system
- Full test/typecheck/verification discipline

**Plus a set of differentiating features (§5) that no major harness has as a coherent whole.**

**Assumptions**
- Single-user, local-first tool (no server dependency required; WebUI is optional local server).
- Stack chosen by user: **TypeScript + Bun + @mariozechner/pi-tui** (pi's own TUI library), Vercel AI SDK, Hono+React WebUI.
- Greenfield: `/Users/adrian/Projects/H` is empty (only `.pi/todos/`).

## 2. Key Findings

- **Prior art in user's projects** (informative, not reused wholesale):
  - `~/Projects/harness2` — Restate+Postgres mission platform (too heavy, server-based); its durable-execution ideas are re-derived locally in §5.4.
  - `~/Projects/nullharness` — Ink-based interactive TUI harness (Ink adds reconciler overhead for high-frequency streaming; pi-tui is purpose-built).
- **pi itself** installed locally (`~/.local/lib/node_modules/@earendil-works/pi-coding-agent`) — Node ESM, bun-compiled binary, vitest, `.pi/` config dir with sessions/skills/extensions. Style reference for CLI ergonomics.
- **Mastra Code** (reference for persistent memory): `pi-tui` TUI → AgentController → Agent → LibSQL storage, with **observational memory** (observations generated from conversation, reflected/consolidated, recalled across threads of the same project). Confirms the memory design and that pi-tui is production-proven for this exact use.
- Library availability verified on npm (2026-12-30): `@mariozechner/pi-tui@0.73.1`, `ai@7.1.23`, `@ai-sdk/openai-compatible@3.0.112`, `@modelcontextprotocol/sdk@1.32.3`, `zod@4.6.7`, `hono@5.0.7`.
- Environment rule: builds/tests must run in **Boat sandboxes**, never this machine (AGENTS.md). Verification uses `boat run --push . -- bun typecheck && bun test`.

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
│   │       ├── providers/        # registry, AI SDK adapters, router, fallback, cost ledger
│   │       ├── agent/            # loop (streamText multi-step), event bus, run controller, abort
│   │       ├── tools/            # read, write, edit, bash, grep, glob, ls, todo, task, fork, mcp-*
│   │       ├── approval/         # permission engine: modes + rules + prompt protocol
│   │       ├── sandbox/          # exec adapters: process | docker | (later bwrap)
│   │       ├── context/          # ContextOS: paged context hierarchy, cache compiler, compaction
│   │       ├── memory/           # long-term/episodic/working, embeddings, recall, observer
│   │       ├── session/          # SQLite index + event-sourced JSONL, resume, fork/branch, undo
│   │       ├── journal/          # durable run journal: side-effect log, idempotent resume
│   │       ├── governor/         # anti-stuck loop detection, escalation ladder
│   │       ├── mcp/              # MCP client (consume) + H-as-MCP-server (expose)
│   │       ├── skills/           # SKILL.md loader + skillforge synthesizer
│   │       ├── hooks/            # lifecycle hook registry (config + plugin)
│   │       ├── plugins/          # plugin loader + public plugin API
│   │       └── index.ts          # public API: createHarness(), RunOptions…
│   ├── cli/                      # @h/cli — bin `h`; argparse; headless -p; subcommands
│   ├── tui/                      # @h/tui — pi-tui app: chat, overlays, slash commands, themes
│   └── web/                      # @h/web — Hono server (SSE) + React/Vite client
```

### Data model (SQLite via `bun:sqlite`, WAL, single DB at OS app-data dir)

```sql
projects(id INTEGER PK, key TEXT UNIQUE,        -- hash of cwd | git-remote
         path TEXT, git_remote TEXT, created_at)
sessions(id TEXT PK, project_id INT, title, model, mode, status, parent_session_id TEXT NULL,
         branch_point_event INT NULL,           -- fork support
         tokens_in INT, tokens_out INT, cost_usd REAL, status,
         created_at, updated_at)
observations(id INTEGER PK, project_id INT, session_id TEXT NULL,
             kind TEXT,          -- observation|decision|summary|reflection
             content TEXT, tokens INT, embedding BLOB, metadata_json TEXT,
             created_at, superseded_by INT NULL)
usage(id INTEGER PK, session_id TEXT, model TEXT, provider TEXT,
      prompt_tokens INT, completion_tokens INT, cache_tokens INT,
      cost_usd REAL, created_at)
decisions(id INTEGER PK, session_id TEXT, kind TEXT,   -- assumption|decision|reversal
          summary TEXT, rationale TEXT, alternatives_json TEXT,
          reversible INT, undo_json TEXT, created_at)   -- Assumption Ledger (§5.7)
runs(id INTEGER PK, session_id TEXT, goal TEXT, status, plan_path TEXT,
     budget_usd REAL, spent_usd REAL, attempt INT, created_at)  -- goal loop
```

Session transcripts: `<dataDir>/sessions/<id>.jsonl` — append-only, **event-sourced** (`message`, `tool_result`, `checkpoint`, `compaction`, `observation`, `branch`, `journal_entry`); SQLite holds the index. Full history enables fork/branch (§5.3) and crash recovery.

### Config layers

`~/.h/config.json` (user) ← `<project>/.h/config.json` (project) ← env overrides. `.h/` also holds project-local skills/plans. Config keys: `providers`, `models` (route tiers: `main`/`fast`/`embed`/`verifier`), `routing.fallbacks[]`, `approval` (mode + rules), `sandbox` (adapter, image, network), `mcpServers`, `hooks`, `plugins`, `skills.paths`, `memory`, `contextos` (paging L1–L4, cache), `governor`, `budgets`, `privacy` (redaction, airplane mode), `ui.theme`.

## 4. Core Design (key seams)

```ts
// Agent (core/agent)
interface AgentService {
  run(input: RunInput, opts?: RunOptions): AsyncIterable<AgentEvent>;
  // AgentEvent = text-delta | tool-call | tool-result | approval-request
  //            | session-meta | usage | compaction | journal | done | error
}
interface RunInput { prompt: string; sessionId?: string; resume?: boolean;
                    model?: string; tools?: string[]; maxSteps?: number; budget?: Budget; }
```

- **Loop**: `ai` SDK `streamText` + tool exec via a `Tool` registry; zod-validated args; per-tool `readOnly` flag; approval gate before side effects; structured schema-repair loop for local models with weak function calling.
- **Tools (v1)**: `read`, `write`, `edit` (search/replace w/ diff feedback), `bash` (sandbox adapter + timeout + output cap), `grep` (`rg` if present, JS fallback), `glob`, `ls`, `todo` (plan tracker), `task` (subagent), `worldlines` (parallel strategies, §5.2), `fork` (session branching, §5.3), `mcp__*` bridged tools.
- **Subagents**: `task` spawns `h --headless --task` children (JSONL over stdio), parallel with concurrency cap and per-child model/tool scope; parent receives result + usage. Isolation: same-cwd (default), git worktree, or docker.
- **Routing/fallback**: intents `main | fast | embed | verifier`. Config chains (e.g. `main: [openrouter/x, ollama-local/y]`); on transport/tool error or 429 → next; all calls flow through the cost ledger; the **context cache compiler** (§5.1) shapes prompts for prompt-cache hits before every call.

## 5. Differentiators — what makes H better than Claude Code, pi, Codex

Each is opt-in where experimental; all are testable and scoped into phases (§6).

**5.1 ContextOS — context as a paged memory hierarchy + prompt-cache compiler.**
Instead of naive truncate/compact, context is managed like an OS: **L1** live window (system + recent), **L2** working summary (structured compaction), **L3** SQLite memory recall (embeddings), **L4** cold storage = the repo/session log, re-fetched on demand ("demand paging": tool results and file bodies are evicted to stubs — path + hash + symbol outline — and re-read via a `page-in` tool only when the model needs them). A **cache compiler** reorders/assembles blocks to keep provider prompt-cache prefixes stable (maximize cache hits, cut cost), and measures an explicit *information budget* per call (what was kept vs dropped and why). Claude Code/pi truncate linearly; nobody else does demand-paging + cache-aware assembly.

**5.2 Parallel world-lines ("elections").** One command (`h elect "task" --n 4`, or model decides) runs N implementation strategies concurrently in isolated sandboxes (worktrees/containers, mixed models/temps), runs the project's own test suite as judge, auto-merges the winner, and archives losers as named branches for later inspection. Best-of-N with automatic selection — Codex/Claude Code do sequential retries at best.

**5.3 Session branching & time travel.** Sessions are event-sourced; any message/tool step can be forked into a named branch (`/fork`, `fork` tool), multiple branches can run concurrently in parallel, and transcripts can be merged or diffed. Claude Code added linear rewind; H gives it git semantics (branch, label, merge, compare outcomes side-by-side in TUI/WebUI).

**5.4 Durable local execution journal.** Every side-effecting step (tool call, provider call) is journaled with idempotency keys; SIGKILL/power loss mid-run resumes exactly at the tool boundary on relaunch (`h resume`), with dedup so tools never double-apply. Restate-style semantics, but 100% local files/SQLite — no server. Long-horizon autonomous runs (days) become safe on a laptop.

**5.5 Anti-stuck governor.** Real-time loop detection (repeated identical tool calls, thrashing edits, failing-test loops) with graduated interventions: inject a course-correction note → force replan → escalate model tier (fast → main → ensemble) → stop and ask the human. Fully transparent: every intervention is an event in the transcript, never silent.

**5.6 Cross-model adversarial verification.** The `verifier` tier defaults to a *different model family* than the implementer; it receives evidence-only prompts (diffs, test output, logs — not the implementer's narrative) to prevent rubber-stamping. Verification artifacts attach to the session as a **verification ledger** (commands run, exit codes, outputs) that future sessions can trust and re-derive.

**5.7 Assumption Ledger + Decision Journal.** Every autonomous choice (ambiguity resolved silently, convention assumed, dependency added) is recorded: decision, rationale, alternatives considered, reversibility, and undo instructions. `/ledger` shows the run's decisions as a filterable journal; user can overturn any entry and H re-plans. Answers "why did the agent do that?" across sessions — no other harness exposes this.

**5.8 Skillforge — self-synthesizing skills.** The memory system watches for repeated cross-session workflows (same sequence of tools/commands on similar code shapes) and proposes a new skill, slash command, or AGENTS.md instruction as a reviewable diff. The harness improves its own tooling from real usage, with human approval.

**5.9 Secret-hygiene firewall + airplane mode.** Secrets found in tool outputs/files are detected (entropy + known formats), auto-redacted from context, transcripts, and logs at the boundary; `.env`-class files are read-deny by default with explicit per-file overrides. `h --airplane` (or config) hard-blocks network beyond local endpoints — everything (models, embeddings, memory) runs on local OpenAI-compatible servers only.

**5.10 H as an MCP server.** Beyond consuming MCP servers, H *exposes* its agent over MCP (one command: `h serve --mcp`), so Claude Desktop, IDEs, or other agents can drive H sessions as a tool. Instant composability with the rest of the user's fleet.

## 6. Implementation Phases

Each phase ends with typecheck + green tests in a Boat sandbox (`boat run --push . -- bun typecheck && bun test`) and a reviewed diff.

**Phase 0 — Scaffold**: monorepo, tsconfig strict, bunfig, scripts, README, dir conventions.

**Phase 1 — Core engine + headless CLI + durable journal** (first usable harness)
- Config layering (zod), provider registry + `@ai-sdk/openai-compatible` (+ anthropic/google adapters), routing + fallback, usage/cost ledger.
- Agent loop with streaming events; tools read/write/edit/bash/grep/glob/ls with sandbox + approval (default mode).
- Session persistence (SQLite + event-sourced JSONL) **including the durable journal** (§5.4) and crash-resume.
- `h -p "prompt"` headless with `--json` NDJSON stream; `--continue`, `--resume`, stdin pipe.

**Phase 2 — TUI (pi-tui) + time travel**
- Chat REPL: streaming markdown, tool-call blocks (collapsible, args/diffs), approval overlays, editor with slash autocomplete, themes (pi-style).
- Session picker/resume; `/model`, `/provider`, `/cost`, `/tools`, `/memory`, `/compact`, `/undo`, `/plan`, `/fork`, `/branches`, `/help`.
- File checkpoints + undo; `Esc` interrupts (abort propagation); session **branch/fork/merge UI** (§5.3) in TUI.

**Phase 3 — Memory + ContextOS (compression & cache compiler)**
- Observer pipeline (post-turn, async), consolidation, embeddings + recall, `/memory` browser.
- **ContextOS L1–L4 paging + compaction + information budget** (§5.1); cache-compiler prompt assembly; `/context` inspector showing what's in L1–L4 and why; per-session budget enforcement; `/cost` report.

**Phase 4 — Subagents + long-horizon autonomy + world-lines**
- `task` tool, parallel children, concurrency caps, progress relay.
- Planning flow: plan files (`.h/plans/`), `todo` tracker, implement → test → **independent cross-model verifier** (§5.6) → revise; goal-loop runner (`h --goal`) resumable via the durable journal.
- **Governor** (§5.5) wired into loop detection + escalation ladder.
- **World-lines/elections** (§5.2): parallel strategies in sandbox isolation, test-judged selection, winner merge, loser archival; **Decision Journal / Assumption Ledger** (§5.7) recorded by planner + verifier.

**Phase 5 — Extension surface**
- MCP client (stdio + http) with namespacing and per-server allow; `h mcp` management.
- Skills (SKILL.md, layered dirs), hooks (config + API), plugins (`activate(api)` — register tools/commands/providers/hooks/skills).
- Sandbox adapters: `process` (default), `docker` (exec, mounts, network policy), permission-rule engine.
- **Secret hygiene + redaction firewall + airplane mode** (§5.9); **H-as-MCP-server** (§5.10).

**Phase 6 — WebUI + packaging**
- `h serve`: Hono API (SSE events), React/Vite UI: sessions with branch tree, chat, approvals, decision ledger, cost dashboard. Local token auth.
- npm distribution (`h` bin) + `bun build --compile` single binary; docs.

**Phase 7 — Differentiator hardening**
- **Skillforge** (§5.8): cross-session pattern detection, skill synthesis with review diffs.
- World-lines election analytics (win-rate per strategy/model), ledger retention tuning, cache-hit metrics dashboard.

## 7. Verification Plan

- **Unit**: bun test per package; fake provider (scripted model responses) for loop/tools/approval/compaction tests; tmpdir SQLite/JSONL repos.
- **Typecheck**: `tsc --noEmit` per package (strict).
- **E2E** (fake provider unless noted): headless runs asserting tool calls; **journal resume** after SIGKILL mid-run (kill -9 in Boat sandbox, relaunch, verify no double-applied edits); **branch/fork/merge** correctness; **ContextOS** eviction + recall behavior (token accounting, cache-hit ratio on fake provider); **elections** pick the strategy whose project tests pass; **governor** triggers on scripted doom-loop; **redaction** masks seeded secrets in transcript/log/memory; ledger reversal.
- **TUI**: pi-tui render snapshots where feasible + manual scripts; WebUI API e2e via Hono `app.request`.
- All builds/tests execute in Boat sandboxes per AGENTS.md (never on this machine).

## 8. Risks & Mitigations

- **pi-tui is 0.x** → pin exact version behind a thin `@h/tui` adapter; isolate breaking changes.
- **Local models with weak tool-calling** → strict zod repair loop; tool-support feature detection; degrade to plan-friendly behavior.
- **ContextOS complexity** → ship as explicit layering first (L2 compaction), paging (L4) second behind a flag; both behind one interface with deterministic token accounting tests.
- **World-lines cost blowups** → hard caps: max concurrent sandboxes, max per-line spend, default N=3, disabled by default outside `elect`/explicit config.
- **Journal correctness** → idempotency keys + crash tests are first-class (E2E kill-and-resume suite), not an afterthought.
- **Scope volume** → phased, independently verifiable; parallel module work delegated to subagents where tasks are disjoint.

## 9. Open Questions (non-blocking; defaults chosen)

- Final name/binary: working title **H**/`h` (trivially renamable later).
- License: none chosen yet (will add MIT unless user prefers otherwise).
- Default embedding source for recall: local Ollama if configured, else deterministic lexical fallback (no external calls without config).
- Default verifier model family mismatch policy: warn (not error) if verifier family == implementer family.

## 10. Rejected Alternatives

- **Restate/Postgres durability stack** (harness2-style): requires infra services; SQLite + local journal suffices (§5.4 re-derives the guarantee locally).
- **Ink/React TUI** (nullharness-style): reconciler overhead under high-frequency streaming; pi-tui is the exact library used by pi and mastracode.
- **Rust/Go core**: best perf but materially slower to reach the full feature list; loses React/web reuse; Bun already compiles to a native binary.
- **LangChain/Mastra framework adoption**: powerful but locks the core loop into framework abstractions; a thin Vercel-AI-SDK-based loop keeps control of routing, fallback, and cost accounting.
