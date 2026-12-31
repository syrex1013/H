# ![H Coding Harness](docs/assets/h-banner.svg)

**H is a terminal coding agent for work that spans more than one session.** Give it a goal and a check command. Pin a constraint while it works, return to an earlier decision, or see which files have changed since the last passing test.

[Quick start](#quick-start) · [First goal](#first-goal) · [Keyboard shortcuts](docs/guide.md#keyboard-shortcuts) · [Configuration](docs/guide.md#configuration) · [Development](#development)

![H reviewing a second attempt after a failed test, with a pinned instruction and live task progress](docs/assets/goal.png)

*Captured in H with a scripted local model. The file edits and Bun test runs are real.*

## Quick start

Build from source with [Bun](https://bun.sh/) and Git. The examples use Bun 1.3.14.

```sh
git clone https://github.com/syrex1013/H.git
cd H
bun install --frozen-lockfile
bun run compile
./h --version
```

Use a [local model with tool calling](docs/guide.md#configuration) or set one supported provider key in your shell. With no providers configured, H checks for `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY` and `OPENROUTER_API_KEY`.

```sh
./h doctor
./h
```

`doctor` shows the selected provider and model without making an inference request. To work in another repository, run `./h --cwd /path/to/project`. Press **?** in an empty editor to browse commands.

> [!IMPORTANT]
> Start in a trusted checkout. H reads project settings from `.h/config.json` and runs approved commands on your machine by default. Hosted models receive prompts and relevant tool output. [Review permissions and storage](docs/guide.md#permissions-and-data).

## First goal

Try this in a project that uses `bun test`. For another test runner, [set the check command](docs/guide.md#configuration) first.

```text
/goal Fix slug spacing. Cover repeated spaces, tabs and blank input with tests.
```

1. **Plan.** H inspects the project with read-only tools and saves a checklist.
2. **Build.** Review proposed changes. Type `Preserve existing URL slugs.` and press **Ctrl+P** to carry that constraint into the next step and subsequent retries.
3. **Test.** H runs the project check. A failure goes back to the next build attempt with its output.
4. **Review.** A fresh reviewer sees the goal, pins, recorded edits and check output. A goal passes only after a zero exit code and an explicit `PASS`.

The default limit is three attempts. Press **Esc** to pause. Reopen with `./h -c`, inspect `/progress` and run `/continue` when ready.

## Revisit a decision

**Ctrl+X** opens the timeline. Search by file, task, model or output. When idle, select a checkpoint and press **Enter** to branch the conversation. Use `/compare` to see where two approaches diverged, including checks, costs and files touched.

![The timeline shows a failed first build and a successful second build with its checks and review](docs/assets/timeline.png)

**Branches share the working directory.** A conversation fork leaves files in place. Use Git worktrees when you need separate copies of the code.

## Check the result

Run `/check` without calling a model. Open `/proof` to see the command, output, exit code, review and whether recorded files still match. A previous pass stays in history even if you edit a file afterward. [See how H identifies stale results](docs/guide.md#check-evidence).

## Development

```sh
bun packages/cli/src/index.ts   # Start from source
bun run typecheck
bun test
bun run compile                # Build ./h
```

The Bun workspace contains [the agent and tools](packages/core), [the Pi-based terminal UI](packages/tui), [the CLI](packages/cli) and [the local web interface](packages/web). The [user guide](docs/guide.md) covers keyboard controls, session recovery, budgets, headless runs and MCP.
