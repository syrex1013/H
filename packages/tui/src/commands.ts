import { existsSync, readdirSync } from "node:fs";
import { copyFile, constants, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fuzzyFilter, type SlashCommand } from "@earendil-works/pi-tui";
import {
  compact, estimateMessagesTokens, findProjectDir, forkSession, parseModelRef, redactSecrets, sessionId, undoLast,
  type HarnessContext,
} from "@h/core";
import { dialog } from "./dialog.ts";
import { compareWith } from "./compare.ts";
import { inspectHistory } from "./inspector.ts";
import { clean } from "./theme.ts";
import type { Workspace } from "./view.ts";

const modes = {
  default: "Ask before changes",
  plan: "Read-only tools",
  acceptEdits: "Allow file edits automatically",
  yolo: "Allow all tools without asking",
};

const builtins = {
  help: "Browse commands and keyboard shortcuts",
  goal: "Plan, build, test and review an objective",
  continue: "Resume the last paused goal",
  progress: "Show the goal checkpoint and latest evidence",
  timeline: "Inspect turns and fork from a checkpoint",
  compare: "Compare sessions after their last shared event",
  check: "Run a local project check without inference",
  proof: "Inspect recorded checks, reviews and file changes",
  pin: "Keep an instruction across steps and compaction",
  pins: "Inspect or remove pinned instructions",
  model: "Choose a model or enter provider/model",
  provider: "Browse configured providers",
  sessions: "Search project sessions",
  resume: "Resume a session by name or ID",
  new: "Start a new session",
  rename: "Name the current session",
  fork: "Copy this conversation into a branch",
  branches: "Browse and resume branches",
  permissions: "Choose an approval mode",
  ...modes,
  status: "Show session details",
  cost: "Show tokens and estimated cost",
  usage: "Show tokens and estimated cost",
  context: "Estimate conversation size",
  compact: "Summarize conversation context",
  memory: "Show project observations",
  ledger: "Show decisions",
  todos: "List tasks",
  tools: "List registered tools",
  mcp: "Show configured MCP servers",
  doctor: "Check models, providers and tools",
  undo: "Revert the last journaled changes",
  init: "Create AGENTS.md if missing",
  export: "Save a JSONL transcript",
  clear: "Clear the view, keeping session history",
  quit: "Exit H",
};

function models(ctx: HarnessContext) {
  const { config } = ctx.opts;
  const refs = new Set<string>();
  for (const ref of [config.models.main, config.models.fast, config.models.verifier, ...Object.values(config.routing?.fallbacks ?? {}).flat()]) {
    if (ref) refs.add(ref);
  }
  for (const [provider, spec] of Object.entries(config.providers)) {
    for (const id of spec.models ?? []) refs.add(`${provider}/${id}`);
  }
  return [...refs].map((ref) => ({ value: ref, label: ref }));
}

export function slashCommands(ctx: HarnessContext): SlashCommand[] {
  const commands: SlashCommand[] = Object.entries(builtins).map(([name, description]) => ({ name, description }));
  const dir = join(ctx.opts.cwd, ".h", "commands");
  if (existsSync(dir)) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const name = file.name.slice(0, -3);
      if (file.isFile() && file.name.endsWith(".md") && name && !/\s/.test(name) && !Object.hasOwn(builtins, name)) {
        commands.push({ name, description: "Project command" });
      }
    }
  }
  const model = commands.find((command) => command.name === "model")!;
  model.getArgumentCompletions = (query) => fuzzyFilter(models(ctx), query, (item) => item.value);
  return commands;
}

async function chooseModel(view: Workspace, ref: string, provider?: string) {
  const { ctx, ui, c, chat } = view;
  const { config } = ctx.opts;
  if (!Object.keys(config.providers).length) {
    chat.notice("No provider configured", "Add a provider and models.main to ~/.h/config.json or .h/config.json.");
    return;
  }
  if (!ref) {
    const items = models(ctx).filter((item) => !provider || item.value.startsWith(provider + "/"));
    if (items.length) {
      const choice = await dialog(ui, c, {
        title: provider ? `Models · ${provider}` : "Models", search: true, selected: config.models.main,
        items: [...items, { label: "Enter another model…", value: "" }],
      });
      if (choice === undefined) return;
      ref = choice;
    }
    if (!ref) {
      const value = await dialog(ui, c, { title: "Model", placeholder: provider ? `Model ID for ${provider}` : "provider/model" });
      if (!value) return;
      ref = provider ? `${provider}/${value}` : value;
    }
  }
  if (/\s/.test(ref) || ref.endsWith("/")) throw new Error("Use /model provider/model");
  config.models.main = parseModelRef(config, ref).ref;
  chat.notice("Model", config.models.main);
}

async function sessions(view: Workspace, cmd: string, arg: string) {
  const { ctx, ui, c, chat } = view;
  const { store } = ctx.session;
  const projectId = store.upsertProject(findProjectDir(ctx.opts.cwd));
  let id: string | undefined;
  if (cmd === "new") {
    id = store.createSession({ id: sessionId(), projectId }).id;
  } else {
    const branches = cmd === "branches";
    const compare = cmd === "compare";
    const rows = store.listSessions(projectId, 200).filter((row) => (!branches || row.parent_id)
      && (!compare || (row.id !== ctx.session.id && existsSync(ctx.sessionLog.sessionPath(row.id)))));
    const title = compare ? "Compare sessions" : branches ? "Branches" : "Sessions";
    if (!rows.length) return chat.notice(title, compare ? "Open another session or fork from /timeline first." : "No branches yet. Use /fork <name> to create one.");
    if (arg) {
      id = rows.find((row) => row.id === arg || row.title === arg)?.id;
      if (!id) throw new Error(`No matching project session for “${arg}”`);
    } else {
      id = await dialog(ui, c, {
        title, search: true, placeholder: "Find by name or ID…",
        selected: compare ? store.getSession(ctx.session.id)?.parent_id ?? undefined : undefined,
        items: rows.map((row) => {
          const date = new Date(row.updated_at).toLocaleString();
          const name = row.title || row.branch_label;
          return {
            value: row.id,
            label: (row.id === ctx.session.id ? "● " : "") + (name || date),
            description: branches ? `From ${row.parent_id}` : name ? date : row.id,
          };
        }),
      });
    }
  }
  if (!id) return;
  if (cmd === "compare") return compareWith(view, id);
  return openSession(view, id);
}

async function openSession(view: Workspace, id: string) {
  const { ctx } = view;
  const session = await ctx.sessionLog.open(id);
  const events = await ctx.sessionLog.readAll(id);
  ctx.session = session;
  ctx.bindSession();
  session.store.touchSession(id);
  view.restore(events);
}

/** Project commands return a prompt for the same turn path used by typed text. */
export async function handleCommand(view: Workspace, input: string, quit: () => void): Promise<string | void> {
  const { ctx, chat, c, ui } = view;
  const { config, cwd } = ctx.opts;
  const { session } = ctx;
  const [cmd, ...rest] = input.slice(1).split(/\s+/);
  const arg = rest.join(" ");
  const providers = Object.keys(config.providers);
  switch (cmd) {
    case "help": {
      const selected = await dialog(ui, c, {
        title: "Commands", search: true, placeholder: "Find a command…",
        message: "Ctrl+X timeline   Ctrl+P pin draft even during a run\nCtrl+G goal draft   Ctrl+T tasks   Shift+Tab permissions\nCtrl+L models   Ctrl+R sessions   Ctrl+O tool details\nCtrl+J newline  PgUp/PgDn scroll   Ctrl+Shift+F search\nEsc stop        Ctrl+C clear or quit",
        hint: "Enter insert   Esc cancel",
        items: view.commands.map(({ name, description }) => ({ label: "/" + name, value: name, description })),
      });
      if (selected) view.editor.setText(`/${selected} `);
      break;
    }
    case "quit":
    case "exit":
      return quit();
    case "clear":
      ui.resetTextSelection();
      chat.clear();
      break;
    case "new":
    case "sessions":
    case "resume":
    case "compare":
    case "branches":
      return sessions(view, cmd, arg);
    case "timeline": {
      const entry = await inspectHistory(view, "timeline");
      if (!entry) return;
      const label = await dialog(ui, c, {
        title: `Fork after #${entry.seq}`, placeholder: "Name the new branch…",
        message: "Copy the conversation through this checkpoint and switch to the branch. Files stay as they are.",
      });
      if (!label) return;
      const branch = await forkSession(ctx.sessionLog, session.store, { parentId: session.id, cwd, label, upToSeq: entry.seq });
      await openSession(view, branch.id);
      chat.notice(`Branch · ${label}`, `From event #${entry.seq}  ·  /compare to compare sessions`);
      break;
    }
    case "proof": {
      const entry = await inspectHistory(view, "proof");
      if (!entry) return;
      if (entry.cwd && entry.cwd !== await realpath(cwd)) return chat.notice("Different working directory", `This check ran in ${entry.cwd}.`);
      if (clean(entry.title) !== entry.title || /[\r\n]|\[REDACTED\]/.test(entry.title)
        || redactSecrets(entry.title, config.privacy.redactPatterns) !== entry.title) {
        return chat.notice("Enter the check manually", "Use /check followed by the full command.");
      }
      view.editor.setText(`/check ${entry.title}`);
      break;
    }
    case "pin": {
      const text = input.slice(4).trim() || await dialog(ui, c, {
        title: "Pin an instruction", placeholder: "What should H keep in mind?",
        message: "Included in future requests in this session until removed in /pins.",
      });
      if (text) await view.pin(text);
      break;
    }
    case "pins": {
      if (!session.pins.size) return chat.notice("No pins", "Use /pin or press Ctrl+P with a draft.");
      const choice = await dialog(ui, c, {
        title: "Pinned instructions", hint: "Enter inspect   Esc close",
        items: [...session.pins].map(([seq, text]) => ({ value: String(seq), label: `#${seq}  ${text}` })),
      });
      if (!choice) return;
      const answer = await dialog(ui, c, {
        title: `Pin #${choice}`, message: session.pins.get(Number(choice)),
        items: [{ value: "keep", label: "Keep pinned" }, { value: "remove", label: "Remove from future requests" }],
      });
      if (answer === "remove") {
        await ctx.sessionLog.append(session, { type: "unpin", pinSeq: Number(choice) });
        chat.notice(`Removed pin #${choice}`);
      }
      break;
    }
    case "model":
      return chooseModel(view, arg);
    case "provider": {
      if (!providers.length) return chooseModel(view, "");
      const provider = arg || await dialog(ui, c, {
        title: "Providers", search: true,
        items: providers.map((name) => ({ value: name, label: name, description: config.providers[name].kind })),
      });
      if (!provider) return;
      if (!providers.includes(provider)) throw new Error(`Unknown provider “${provider}”`);
      return chooseModel(view, "", provider);
    }
    case "permissions":
    case "default":
    case "plan":
    case "acceptEdits":
    case "yolo": {
      const choice = cmd === "permissions" ? await dialog(ui, c, {
        title: "Approval mode", selected: config.approval.mode,
        items: Object.entries(modes).map(([value, description]) => ({ value, label: value, description })),
      }) : cmd;
      if (choice && Object.hasOwn(modes, choice)) {
        const mode = choice as keyof typeof modes;
        ctx.toolCtx.setApprovalMode?.(mode);
        chat.notice(`Permissions · ${mode}`, modes[mode]);
      }
      break;
    }
    case "status":
      chat.notice(view.title || "Session", `${session.id}\n${cwd}\n${config.models.main ?? "No model"}  ·  ${config.approval.mode}  ·  ${config.sandbox.mode}\n${chat.usage}`);
      break;
    case "progress": {
      const state = view.goal;
      if (!state) return chat.notice("No goal yet", "Use /goal followed by an objective to start.");
      chat.notice(`Goal ${state.status} · ${state.phase} · ${state.attempt}/${state.maxAttempts}`,
        [state.objective, state.planPath, state.testCommand, state.message, chat.usage].filter(Boolean).join("\n"));
      break;
    }
    case "cost":
    case "usage":
      chat.notice("Session usage", chat.usage);
      break;
    case "todos": {
      const result = await ctx.registry.get("todo")?.run({ action: "list" }, ctx.toolCtx);
      chat.notice("Tasks", result?.content ?? "Todo tool unavailable");
      break;
    }
    case "mcp":
      chat.notice("MCP servers", Object.keys(config.mcpServers).map((name) =>
        `${name}  ·  ${ctx.mcp.some((server) => server.name === name) ? "connected" : "offline"}`).join("\n") || "No servers configured.");
      break;
    case "doctor":
      chat.notice("Diagnostics", `Model       ${config.models.main ?? "none"}\nProviders   ${providers.join(", ") || "none"}\nTools       ${ctx.registry.names().length}`);
      break;
    case "init": {
      const file = join(cwd, "AGENTS.md");
      if (existsSync(file)) return chat.notice("AGENTS.md already exists");
      await writeFile(file, "# AGENTS.md\n\nProject instructions for H.\n", { flag: "wx" });
      chat.notice("Created", file);
      break;
    }
    case "export": {
      const file = resolve(cwd, arg || `${session.id}.jsonl`);
      if (!session.seq) return chat.notice("Nothing to export yet");
      await copyFile(session.file, file, constants.COPYFILE_EXCL);
      chat.notice("Exported", file);
      break;
    }
    case "rename": {
      const title = arg || await dialog(ui, c, { title: "Rename session", placeholder: "Session name" });
      if (title) {
        session.store.updateSession(session.id, { title });
        view.title = title;
      }
      break;
    }
    case "memory":
      chat.notice("Memory", ctx.memory.list(20).map((row) => `[${row.kind}] ${row.title}`).join("\n") || "No observations yet.");
      break;
    case "context":
    case "compact": {
      const events = await ctx.sessionLog.readAll(session.id);
      const messages = events.filter((event) => event.type === "message");
      if (cmd === "context") {
        chat.notice("Conversation", `~${estimateMessagesTokens(messages)} tokens  ·  ${config.contextos.headroomTokens} reserved  ·  ${config.contextos.toolResultSoftCapTokens} per tool result`);
        break;
      }
      if (!messages.length) return chat.notice("Nothing to compact yet");
      const result = await compact(messages.map((event) => event.role === "tool"
        ? { role: "assistant", content: JSON.stringify(event.content) }
        : { role: event.role, content: event.content }));
      await ctx.sessionLog.append(session, { type: "compaction", summary: result.summary, upToSeq: events.at(-1)?.seq ?? 0 });
      chat.notice(`Compacted · ${result.inputTokens} tokens`, result.summary.slice(0, 240));
      break;
    }
    case "undo": {
      const result = await undoLast(ctx.journal, session.id);
      chat.notice("Undo", result.reverted.join("\n") || "Nothing to undo.");
      break;
    }
    case "fork": {
      const branch = await forkSession(ctx.sessionLog, session.store, { parentId: session.id, cwd, label: arg || undefined });
      chat.notice("Branch created", `${branch.id}  ·  Use /branches to switch`);
      break;
    }
    case "tools":
      chat.notice("Tools", ctx.registry.names().join("  ·  "));
      break;
    case "ledger":
      chat.notice("Decisions", ctx.ledger.list(session.id, 20).map((row) => `[${row.kind}] ${row.summary}`).join("\n") || "No decisions yet.");
      break;
    default:
      if (view.commands.some((command) => command.name === cmd)) {
        return readFile(join(cwd, ".h", "commands", `${cmd}.md`), "utf8");
      }
      chat.notice("Unknown command", `/${cmd}  ·  Type /help to browse commands.`, true);
  }
}
