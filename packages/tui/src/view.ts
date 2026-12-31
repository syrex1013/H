import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  CombinedAutocompleteProvider, Container, Editor, Key, Loader, ScrollView, TuiAltScreen, VStack, matchesKey,
  truncateToWidth, visibleWidth, type SlashCommand,
} from "@earendil-works/pi-tui";
import {
  findProjectDir, goalPhases, latestGoal, readTodos, redactSecrets,
  type GoalState, type HarnessContext, type SessionEvent, type TodoItem,
} from "@h/core";
import { clean, columns, line, type Theme } from "./theme.ts";
import { Transcript } from "./transcript.ts";
import { welcome } from "./welcome.ts";

class Completions extends CombinedAutocompleteProvider {
  forText = "";

  override async getSuggestions(...args: Parameters<CombinedAutocompleteProvider["getSuggestions"]>) {
    const text = args[0].join("\n");
    const result = await super.getSuggestions(...args);
    if (result && !args[3].signal.aborted) this.forText = text;
    return result;
  }
}

class Prompt extends Editor {
  constructor(ui: TuiAltScreen, private readonly colors: Theme, private readonly completions: Completions) {
    super(ui, colors.editor, { paddingX: 3 });
    this.setAutocompleteProvider(completions);
  }

  override handleInput(data: string) {
    // A fast Enter or Tab can arrive while Pi still shows the previous prefix's menu.
    if (this.isShowingAutocomplete() && (matchesKey(data, Key.enter) || matchesKey(data, Key.tab))
      && this.completions.forText !== this.getText()) super.handleInput("\x1b");
    super.handleInput(data);
  }

  override render(width: number) {
    this.setAutocompleteMaxVisible(Math.max(1, Math.min(7, this.tui.terminal.rows - 10)));
    const rows = super.render(width);
    if (width < 7) return rows;
    const c = this.colors;
    rows[1] = c.bold(c.accent(" ❯ ")) + rows[1].slice(3);
    if (!this.getText() && this.focused) {
      const hint = this.disableSubmit ? "Draft your next message" : width >= 55
        ? "Describe a task or use /goal for autonomous work" : "Ask H…";
      rows[1] = truncateToWidth(rows[1].trimEnd() + c.muted(" " + hint), width, "…", true);
    }
    return rows;
  }
}

class Activity extends Loader {
  private readonly started = Date.now();
  steps = 0;
  calls = 0;

  override render(width: number) {
    const elapsed = Math.floor((Date.now() - this.started) / 1000);
    const indicator = super.render(Math.max(1, width)).at(1)?.trim() ?? "";
    const time = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
    const stats = width >= 68 ? `${this.steps} step${this.steps === 1 ? "" : "s"}  ·  ${this.calls} call${this.calls === 1 ? "" : "s"}  ·  ` : "";
    return [columns(width, indicator, width >= 40 ? `${stats}${time}   Esc stop` : "Esc stop")];
  }
}

export class Workspace {
  readonly chat: Transcript;
  readonly scroll: ScrollView;
  readonly editorSlot = new Container();
  readonly activity = new Container();
  private readonly autocomplete: Completions;
  private readonly fd = Bun.which("fd") ?? Bun.which("fd", { PATH: join(homedir(), ".pi", "agent", "bin") });
  private readonly cwd: string;
  private readonly branch: string;
  private recent: { label: string; updated: number }[] = [];
  private tasks: TodoItem[] = [];
  showTasks = true;
  goal?: GoalState;
  activeModel?: string;
  private readonly drafts = new Map<string, string>();
  private sessionId?: string;
  editor!: Prompt;
  title = "";
  loader?: Activity;

  constructor(
    readonly ui: TuiAltScreen, readonly ctx: HarnessContext, readonly c: Theme,
    readonly commands: SlashCommand[], private readonly submit: (input: string) => void,
  ) {
    const { cwd, config } = ctx.opts;
    this.cwd = line(cwd.startsWith(homedir() + "/") ? "~" + cwd.slice(homedir().length) : cwd);
    const branch = Bun.which("git") && Bun.spawnSync(["git", "branch", "--show-current"], { cwd, stderr: "ignore" });
    this.branch = branch && branch.success ? line(branch.stdout.toString()) : "";
    this.autocomplete = new Completions(commands, cwd, this.fd);
    this.chat = new Transcript(c, config.privacy.redactPatterns);
    const document = new Container();
    document.addChild({ render: (width) => this.home(width), invalidate() {} });
    document.addChild(this.chat);
    this.scroll = new ScrollView(document, {
      primary: true, follow: "end", scrollbar: "auto", scrollbarTrackStyle: c.rule, scrollbarThumbStyle: c.accent,
    });
    ui.setLayoutRoot(new VStack([
      { component: { render: (w) => this.header(w), invalidate() {} }, visible: ({ height }) => height >= 8 },
      { component: this.scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: { render: (w) => this.progress(w), invalidate() {} }, shrink: 1, visible: ({ height }) => height >= 10 },
      { component: this.activity, shrink: 1, visible: () => !ui.hasOverlay() },
      { component: this.editorSlot, shrink: 1, minSize: 3 },
      { component: { render: (w) => this.footer(w), invalidate() {} }, visible: ({ height }) => height >= 6 },
    ]));
  }

  restore(events: SessionEvent[]) {
    const { ctx, ui } = this;
    if (this.sessionId && this.editor.getText()) this.drafts.set(this.sessionId, this.editor.getExpandedText());
    this.sessionId = ctx.session.id;
    this.title = ctx.session.store.getSession(ctx.session.id)?.title ?? "";
    const project = ctx.session.store.upsertProject(findProjectDir(ctx.opts.cwd));
    this.recent = ctx.session.store.listSessions(project, 20)
      .filter((row) => row.id !== ctx.session.id && (row.title || existsSync(ctx.sessionLog.sessionPath(row.id))))
      .slice(0, 3).map((row) => ({
        label: line(row.title || row.branch_label || `Session ${row.id.slice(2, 8)}`), updated: row.updated_at,
      }));
    this.goal = latestGoal(events);
    if (this.goal?.status === "running") this.goal = { ...this.goal, status: "paused", message: "Previous run stopped before completion." };
    this.refreshTasks();
    this.chat.restore(events);
    this.editor = new Prompt(ui, this.c, this.autocomplete);
    const draft = this.drafts.get(this.sessionId);
    if (draft) this.editor.setText(draft);
    this.drafts.delete(this.sessionId);
    this.editor.onSubmit = this.submit;
    for (const event of events) {
      if (event.type === "message" && event.role === "user" && !event.meta?.internal) this.editor.addToHistory(event.content);
      if (event.type === "goal" && event.seq === event.state.startSeq) this.editor.addToHistory(`/goal ${event.state.objective}`);
    }
    this.editorSlot.clear();
    this.editorSlot.addChild(this.editor);
    ui.setFocus(this.editor);
    ui.resetTextSelection();
    this.scroll.scrollToEnd();
  }

  start() {
    const frames = ["·", "✧", "✦", "✧"].map(this.c.accent);
    this.loader = new Activity(this.ui, this.c.accent, this.c.accent, "Working", { frames, intervalMs: 180 });
    this.activity.addChild(this.loader);
  }

  stop() {
    this.loader?.stop();
    this.loader = undefined;
    this.activeModel = undefined;
    this.activity.clear();
    this.chat.finish();
  }

  refreshTasks() {
    this.tasks = readTodos(this.ctx.toolCtx).filter((task) => task && typeof task.title === "string"
      && ["pending", "in_progress", "done"].includes(task.status));
  }

  async pin(draft: string) {
    const text = clean(redactSecrets(draft.trim(), this.ctx.opts.config.privacy.redactPatterns));
    if ([...this.ctx.session.pins.values()].includes(text)) throw new Error("This instruction is already pinned.");
    await this.ctx.sessionLog.append(this.ctx.session, { type: "pin", text });
    this.ui.requestRender();
  }

  updateGoal(state: GoalState) {
    this.goal = state;
    if (state.phase === "plan" && !this.title) this.title = this.ctx.session.store.getSession(this.ctx.session.id)?.title ?? "";
    this.chat.goal(state);
    this.activeModel = undefined;
    const label = { plan: "Planning", build: "Implementing", test: "Running checks", review: "Reviewing evidence" };
    this.loader?.setMessage(label[state.phase]);
    this.ui.requestRender();
  }

  private get showHome() {
    return !this.chat.children.length && this.ui.terminal.rows >= 12 && !this.editor?.isShowingAutocomplete();
  }

  private header(width: number) {
    if (this.showHome) return [];
    const { c, ctx } = this;
    const title = this.title || (ctx.session.seq ? `Session ${ctx.session.id.slice(2, 8)}` : "New session");
    const folder = visibleWidth(this.cwd) > width / 2 ? basename(this.cwd) || "/" : this.cwd;
    const branch = this.branch && width > 56 ? c.violet("  " + this.branch) : "";
    const left = c.accent(c.bold("H")) + "  " + c.bold(folder) + branch + c.muted(`  /  ${line(title)}`);
    const right = (ctx.opts.config.privacy.airplane ? c.warn("airplane  ") : "") + c.muted(ctx.opts.config.sandbox.mode);
    return [columns(width, left, right)];
  }

  private home(width: number) {
    if (!this.showHome) return [];
    const { ctx } = this;
    return welcome(width, this.ui.terminal.rows - this.progress(width).length, this.c, {
      cwd: this.cwd, branch: this.branch, model: ctx.opts.config.models.main,
      title: line(this.title) || (ctx.session.seq ? "Current session" : "New session"),
      recent: this.recent, tools: ctx.registry.names().length, skills: ctx.skills.length,
    });
  }

  private progress(width: number) {
    const { c, goal, tasks } = this;
    const rows: string[] = [];
    const compact = width < 68 || this.ui.terminal.rows < 17;
    const { pins } = this.ctx.session;
    if (pins.size && !this.editor?.isShowingAutocomplete()) {
      const recent = [...pins.values()].at(-1)!;
      rows.push(columns(width, `${c.amber("◆")} ${pins.size} pinned  ${line(recent)}`, c.muted("/pins")));
    }
    if (goal && (goal.status === "running" || goal.status === "paused")) {
      const current = goalPhases.indexOf(goal.phase);
      const paused = goal.status === "paused";
      const attempt = `${goal.attempt}/${goal.maxAttempts}`;
      const label = paused ? c.warn("Paused") : c.accent("Goal");
      const text = line(redactSecrets(goal.objective, this.ctx.opts.config.privacy.redactPatterns));
      if (!compact) {
        rows.push(columns(width, `${label}  ${c.bold(text)}`, c.muted(`Attempt ${attempt}`)));
      }
      const phases = goalPhases.map((phase, i) => {
        const name = phase[0].toUpperCase() + phase.slice(1);
        if (i < current) return c.good(`✓ ${name}`);
        if (i === current) return c.bold(c.accent(`● ${name}`));
        return c.muted(`○ ${name}`);
      });
      const stage = compact ? `${label} · ${phases[current]} ${attempt}` : phases.join(c.rule(" ── "));
      const action = paused ? c.accent("/continue") : goal.phase === "test"
        ? line(redactSecrets(goal.testCommand, this.ctx.opts.config.privacy.redactPatterns)) : "";
      rows.push(columns(width, stage, truncateToWidth(action, Math.max(10, width - visibleWidth(stage) - 6), "…")));
    }
    const done = tasks.filter((task) => task.status === "done").length;
    if (!tasks.length || done === tasks.length || this.editor?.isShowingAutocomplete()) return rows;
    const label = c.violet(compact ? "Tasks" : "Project tasks");
    const count = `${done}/${tasks.length}`;
    if (!this.showTasks) {
      rows.push(columns(width, `${label}  ${count} complete`, c.muted("Ctrl+T expand")));
      return rows;
    }
    const active = tasks.find((task) => task.status === "in_progress") ?? tasks.find((task) => task.status !== "done");
    const title = (task: TodoItem) => line(redactSecrets(task.title, this.ctx.opts.config.privacy.redactPatterns));
    rows.push(columns(width, `${label}  ${count}  ${active ? title(active) : ""}`, c.muted("Ctrl+T")));
    if (!compact && this.ui.terminal.rows >= 22) {
      for (const task of tasks.filter((item) => item !== active && item.status !== "done").slice(0, 3)) {
        rows.push(truncateToWidth(c.muted(`    □  ${title(task)}`), width, "…"));
      }
    }
    return rows;
  }

  private footer(width: number) {
    const { c, chat, ctx } = this;
    const { approval, models, budgets } = ctx.opts.config;
    const model = this.activeModel ?? models.main;
    const mode = approval.mode;
    const tone = mode === "yolo" ? c.error : mode === "acceptEdits" ? c.warn : mode === "plan" ? c.violet : c.good;
    const policy = tone(`● ${mode}`);
    const identity = model ? line(model) : "/model  Choose model";
    const left = policy + c.muted("  ·  ") + (this.showHome && model
      ? c.muted(width >= 80 ? "Shift+Tab permissions" : "permissions") : c.bold(identity));
    if (width < 46) return [truncateToWidth(`  ${policy}  ${identity}`, width, "…")];
    const budget = budgets.sessionUsdCents > 0 ? ` / $${(budgets.sessionUsdCents / 100).toFixed(2)}` : "";
    const usage = chat.inputTokens || chat.outputTokens ? chat.usage + budget : "? shortcuts";
    const hint = chat.hasTools ? "Ctrl+O tools" : this.fd ? "@ files" : "Tab paths";
    const shortcuts = this.loader ? ["Ctrl+X timeline   Ctrl+P pin draft", "Ctrl+P pin draft"] : [`${hint}   Ctrl+G goal`, hint];
    const keys = shortcuts.find((s) => visibleWidth(left) + usage.length + s.length + 9 <= width);
    const right = keys ? `${keys}   ${usage}` : usage;
    return [columns(width, left, c.muted(right))];
  }
}
