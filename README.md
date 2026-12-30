# H — Professional Coding Harness

Local-first coding agent harness in the spirit of pi / Codex, with mastracode-class
per-project persistent memory.

## Status

Active development. See `.agents/plans/` for the approved implementation plan.

## Packages

- `packages/core` — `@h/core`: agent engine (providers, tools, sessions, memory, ContextOS)
- `packages/cli` — `@h/cli`: the `h` binary (headless `-p` mode + subcommands)
- `packages/tui` — `@h/tui`: interactive terminal UI on @mariozechner/pi-tui
- `packages/web` — `@h/web`: optional local WebUI (Hono + React)

## Development

```bash
bun install
bun run typecheck   # tsc --noEmit across packages
bun test            # unit + e2e tests (fake providers, tmpdirs)
```
