# Using H

[Back to the README](../README.md) · [Keyboard shortcuts](#keyboard-shortcuts) · [Configuration](#configuration) · [Goals](#goals-and-recovery) · [Checks](#check-evidence) · [Headless runs](#headless-runs)

Run `h` in a project to open the terminal. The examples below use `h` for the compiled binary. If you are in the source checkout, use `./h` or `./h --cwd /path/to/project`.

![H welcome screen with the ASCII H, project, branch, recent sessions and command hints](assets/welcome.png)

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| **?** or **/** | Browse commands from an empty editor or start command completion |
| **Enter** · **Ctrl+J** · **Up** | Submit, insert a newline or recall a prompt |
| **Tab** · **@** | Complete a command or path, or search for a file |
| **Ctrl+G** | Switch the current draft between a prompt and a goal |
| **Ctrl+P** | Pin the current draft, even while the agent is busy |
| **Ctrl+X** | Search checkpoints and branch from a selected turn |
| **Ctrl+O** · **Ctrl+T** | Expand tool output and diffs, or fold the project task list |
| **Ctrl+L** · **Ctrl+R** | Choose a model or search project sessions |
| **Shift+Tab** | Change permissions |
| **PgUp** · **PgDn** | Scroll the transcript or inspector details |
| **Ctrl+Home** · **Ctrl+End** | Jump to the start or end of the transcript |
| **Ctrl+Shift+F** | Search the transcript on terminals that distinguish modified keys |
| **Esc** | Close a panel, decline an approval, stop a check or interrupt a turn |
| **Ctrl+C** · **Ctrl+D** | Interrupt, clear or exit with Ctrl+C. Exit an empty editor with Ctrl+D |

Use `/help` to search actions by name. Install `fd` for `@` file search and `rg` for faster content search. You can draft a follow-up while H works and send it after the turn ends.

## Configuration

H loads built-in defaults, `~/.h/config.json`, the nearest project's `.h/config.json` and then `H_CONFIG_JSON`. Later settings take precedence. Run `h --config-paths` to see the file locations and `h doctor` to check provider selection. Without a configured provider or a detected key, `doctor` exits with status 1.

For a local OpenAI-compatible server, put this example in `~/.h/config.json`. Replace `your-model` in both places with a model served by your endpoint. Pick one that supports tool calls. If the server requires authentication, set the provider's `apiKeyEnv` to the **name** of an environment variable that holds the key.

```json
{
  "providers": {
    "local": {
      "kind": "openai-compatible",
      "baseURL": "http://127.0.0.1:11434/v1",
      "models": ["your-model"]
    }
  },
  "models": { "main": "local/your-model" }
}
```

Use `/provider` to inspect configured providers or `/model provider/id` to change the active model. Set `models.verifier` for review. Otherwise H tries `models.fast` and then the main model. The review runs in a fresh request without tools, even when both roles use the same model.

Keep project-specific settings in `.h/config.json`. For example, a project with an npm test script can use the following settings.

```json
{
  "goals": { "testCommand": "npm test", "maxAttempts": 3 }
}
```

Set `ui.theme` to `light` for a light terminal or `mono` for plain text. The [configuration schema](../packages/core/src/config/schema.ts) lists the available settings.

## Goals and recovery

Start a goal with `/goal` followed by an objective and measurable acceptance criteria. H saves its plan in `.h/plans/`. The project task list in `.h/todos.json` can span several goals.

- **Steer a run.** Submit `/pin Preserve the public API` or press **Ctrl+P** on a draft. Pins take effect on the next model step and persist through retries, review, context compaction and reopening. Manage them with `/pins`. They grant no permissions.
- **Pause and resume.** Press **Esc**. Completed edits stay on disk. Use `h sessions` to find a session, then `h -c` for the latest in this directory or `h -r <id>` for a specific one. Reopening starts no inference. Inspect `/progress` before `/continue`.
- **Recover interrupted work.** A resumed build inspects existing changes. If a check or review stopped midway, H runs the check again before review. If the check command has changed, confirm which one to use.
- **Explore alternatives.** Use `/timeline` or **Ctrl+X** for a read-only snapshot during a run. When idle, select a checkpoint to fork the conversation and pins through that turn. `/fork <name>` branches at the current tip. Browse with `/branches`, then use `/compare <name-or-id>` to see only the history after the split. Both branches use the same files.

`/clear` clears the view. `/new` starts a separate conversation.

## Check evidence

`/check` runs the configured command. `/check bun test slug` runs a specific command under the same permissions as goal checks. Neither requires an inference request.

In this example, four tests passed on the second attempt. An edit to `slug.ts` afterward made the saved result stale. H displays the change alongside the original output.

![The proof inspector flags slug.ts as changed since four tests passed and shows the previous review](assets/proof.png)

In `/proof`, **Ctrl+R** refreshes file status without rerunning anything. **Enter** copies the selected command into the editor. Review it and press **Enter** again to submit it.

H tracks journaled writes, edits and notebook changes inside the project. Goal checks cover edits for that goal. Manual checks cover the session's edits since its last fork. H compares file contents at check start and finish and during goal review. Changes during those stages pause final approval.

Shell-only changes, external dependencies and unrelated files may affect the result without appearing here. H skips secret paths and cannot verify files larger than 8 MiB.

## Headless runs

Use `-p` for a single turn. A dash reads the prompt from standard input. `--json` emits one JSON event per line.

```sh
h -p "Explain the test layout"
printf '%s\n' "Find the parser entry point" | h -p -
h --json -p "Summarize the public API"
h --plan --goal "Cover blank input in the parser"
```

For a multi-step goal, set the required permissions in a trusted project first. Headless runs deny calls that require an interactive decision. These examples show how to start a goal and, if interrupted, resume the latest one. Repeat any custom check command when resuming.

```sh
h --goal "Fix the parser" --max-attempts 4 --test-command "bun test parser"
h goal -c --test-command "bun test parser"
```

Use `h goal -r <id>` to resume a specific goal. `--max-steps` bounds each agent turn and `--max-attempts` bounds implementation attempts.

Use `/cost` to inspect usage and `/ledger` to review recorded decisions. A positive `budgets.sessionUsdCents` limits estimated spending across the session, including reviews. Estimates require known pricing and can overshoot by one request. Child sessions have separate accounting.

## Permissions and data

Default mode asks before mutating actions. At a goal check prompt you can approve a single execution or the exact automatic check until the goal pauses or finishes. That approval does not extend to shell commands requested by the model.

- `plan` restricts the agent to read-only tools and stops a goal after planning.
- `acceptEdits` allows file edits automatically. Shell commands still follow the approval policy.
- `yolo` allows all tools without asking. Configured shell allow rules match command prefixes. Review them carefully before running unattended.

Native mode runs commands on your machine. Inspect project configuration, hooks and plugins before working in an unfamiliar checkout. `--airplane` restricts model providers to local endpoints. Shell commands can still access the network.

Sessions use `~/.h/h.db` and `~/.h/sessions/*.jsonl` by default. Change the data directory with `--data-dir` or `H_DATA_DIR`. Session history can contain source code, prompts, commands and output. Keep it private.

## Other interfaces

`h serve` starts the local web interface on `127.0.0.1:8787` by default. Open the URL printed in your terminal and keep its access token private. `h serve --mcp` exposes H as a Model Context Protocol server over standard input and output.
