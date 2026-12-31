import { Key, ProcessTerminal, TuiAltScreen, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import {
  modelChain, redactSecrets, runAgentTurn, runCheck, runGoal,
  type AgentTurnOptions, type GoalOptions, type HarnessContext, type RunnerEvent,
} from "@h/core";
import { handleCommand, slashCommands } from "./commands.ts";
import { dialog } from "./dialog.ts";
import { inspectHistory } from "./inspector.ts";
import { createTheme, line } from "./theme.ts";
import { Workspace } from "./view.ts";

export async function runTuiApp(
  ctx: HarnessContext,
  options: Pick<AgentTurnOptions, "modelRef" | "maxSteps"> & Pick<GoalOptions, "testCommand" | "maxAttempts"> = {},
  ui = new TuiAltScreen(new ProcessTerminal(), false, undefined, {
    wheelScrollLines: "auto", scrollToEndIndicator: () => " Jump to latest ",
  }),
): Promise<void> {
  const { config } = ctx.opts;
  if (options.modelRef) config.models.main = modelChain(config, options.modelRef)[0];
  const c = createTheme(config.ui.theme);
  const { promise: closed, resolve: quit } = Promise.withResolvers<void>();
  let controller: AbortController | undefined;
  let approvedCheck: string | undefined;
  let submitting = false;
  let running: Promise<void> | undefined;
  let pinning: Promise<void> | undefined;
  const safe = (text: string) => redactSecrets(text, config.privacy.redactPatterns);

  ctx.opts.askTool = async (req) => {
    if (req.goalCheck && req.command && req.command === approvedCheck) return true;
    const details = req.input && typeof req.input === "object" ? JSON.stringify(req.input, null, 2) : req.command ?? req.title;
    const items = [{ value: "deny", label: "Deny until exit" }, { value: "allow", label: "Allow once" }];
    if (req.goalCheck) items.push({ value: "checks", label: "Allow this check until the goal pauses or finishes" });
    const answer = await dialog(ui, c, {
      title: `Allow ${req.tool}?`, message: safe(details), signal: controller?.signal, items,
      hint: "Enter confirm   Esc deny",
    });
    if (answer === "checks") approvedCheck = req.command;
    return answer === "allow" || answer === "checks";
  };
  ctx.opts.askUser = async (req) => {
    const answer = await dialog(ui, c, {
      title: "Question", message: safe(req.question), signal: controller?.signal,
      items: req.options?.length ? req.options.map((value) => ({ value, label: safe(value) })) : undefined,
    });
    return answer ?? "";
  };

  await ctx.init();
  const view = new Workspace(ui, ctx, c, slashCommands(ctx), (input) => void submit(input));
  const { chat } = view;
  view.restore(await ctx.sessionLog.readAll(ctx.session.id));

  // Keep the harness's default stderr logger out of Pi's fullscreen render buffer.
  const log = { ...ctx.log };
  if (!ctx.opts.logger) {
    ctx.log.info = ctx.log.debug = () => {};
    ctx.log.warn = (message) => { chat.notice("Warning", message); ui.requestRender(); };
    ctx.log.error = (message) => { view.loader?.setMessage(line(safe(message))); };
  }

  async function runPrompt(prompt: string, kind: "prompt" | "goal" | "check" = "prompt", testCommand = options.testCommand) {
    const model = config.models.main;
    const goal = kind === "goal";
    if (!model && kind !== "check") {
      view.editor.setText(goal ? (prompt ? "/goal " + prompt : "/continue") : prompt);
      chat.notice("No model selected", "Press Ctrl+L to choose a model. Your draft is still in the editor.", true);
      return;
    }
    const active = new AbortController();
    controller = active;
    if (kind === "prompt") chat.user(prompt);
    view.start();
    ui.terminal.setProgress(true);
    ui.requestRender();
    const onEvent = (event: RunnerEvent) => {
      switch (event.kind) {
        case "run-start":
          view.activeModel = event.model;
          break;
        case "text-delta":
          chat.delta(event.text);
          break;
        case "tool-input-delta":
          return;
        case "tool-call":
          chat.call(event);
          if (view.loader) view.loader.calls++;
          view.loader?.setMessage(`Running ${line(event.toolName)}`);
          break;
        case "tool-result":
          chat.result(event.toolCallId, event.toolName, event.output, event.isError);
          if (event.toolName === "todo") view.refreshTasks();
          view.loader?.setMessage("Working");
          break;
        case "step-finish":
          chat.endReply();
          if (view.loader) view.loader.steps++;
          chat.addUsage(event.usage.inputTokens ?? 0, event.usage.outputTokens ?? 0, event.costUsd, event.unpriced);
          break;
        case "error":
          view.loader?.setMessage(line(safe(event.message)));
          break;
        case "finish":
          view.loader?.setMessage("Finishing");
          break;
      }
      ui.requestRender();
    };

    try {
      if (kind === "check") {
        view.loader?.setMessage(`Checking · ${line(safe(prompt))}`);
        const check = await runCheck(ctx, prompt, active.signal);
        if (check.report) chat.check(check.report);
        else chat.notice("Check declined", check.denied, true);
        return;
      }
      if (goal) {
        await runGoal(ctx, prompt || undefined, {
          maxSteps: options.maxSteps, maxAttempts: options.maxAttempts, testCommand,
          signal: active.signal, onEvent, onProgress: (state) => view.updateGoal(state),
        });
        return;
      }
      const result = await runAgentTurn(ctx, { prompt, onEvent, maxSteps: options.maxSteps, signal: active.signal });
      if (active.signal.aborted) chat.notice("Interrupted");
      else if (result.finishReason !== "stop") chat.notice(`Turn ended · ${result.finishReason}`);
    } catch (error) {
      if (goal && view.goal?.status === "paused" && view.goal.message === (error as Error).message) return;
      if (!active.signal.aborted) throw error;
      chat.notice("Interrupted");
    } finally {
      view.stop();
      approvedCheck = undefined;
      controller = undefined;
      ui.terminal.setProgress(false);
    }
  }

  async function submit(raw: string, shortcut = false) {
    const input = raw.trim();
    if (!input || submitting) return;
    submitting = true;
    view.editor.disableSubmit = true;
    if (!shortcut) view.editor.addToHistory(input);
    view.scroll.scrollToEnd();
    try {
      if (pinning) await pinning;
      const start = /^\/goal(?:\s|$)/.test(input);
      if (start || input === "/continue") {
        let objective = "";
        let testCommand = options.testCommand;
        const configuredCheck = config.goals?.testCommand ?? "bun test";
        if (start) {
          objective = input.slice(5).trim() || await dialog(ui, c, {
            title: "New goal", placeholder: "What should H complete?",
            message: `Plan, build, check and review · ${options.maxAttempts ?? config.goals?.maxAttempts ?? 3} attempts\nChecks: ${safe(testCommand ?? configuredCheck)}`,
          }) || "";
          if (!objective) return;
          if (view.goal?.status === "paused") {
            const choice = await dialog(ui, c, {
              title: "A goal is paused", message: safe(view.goal.objective),
              items: [{ value: "keep", label: "Keep paused goal" }, { value: "new", label: "Replace with new goal" }],
            });
            if (choice !== "new") return;
          }
        } else if (view.goal?.status !== "paused") {
          chat.notice("No paused goal", "Use /goal followed by an objective to start.");
          return;
        } else if (!testCommand && view.goal.testCommand !== configuredCheck) {
          const selection = await dialog(ui, c, {
            title: "Check command changed",
            message: `Previous\n${safe(view.goal.testCommand)}\n\nCurrent\n${safe(configuredCheck)}`,
            items: [{ value: "cancel", label: "Keep paused" }, { value: "previous", label: "Use previous check" },
              { value: "current", label: "Use current check" }],
          });
          if (!selection || selection === "cancel") return;
          testCommand = selection === "previous" ? view.goal.testCommand : configuredCheck;
        }
        running = runPrompt(objective, "goal", testCommand);
      } else if (/^\/check(?:\s|$)/.test(input)) {
        running = runPrompt(input.slice(6).trim() || options.testCommand || config.goals?.testCommand || "bun test", "check");
      } else {
        const prompt = input.startsWith("/") ? await handleCommand(view, input, quit) : input;
        if (prompt) running = runPrompt(prompt);
      }
      await running;
    } catch (error) {
      chat.notice("Error", error instanceof Error ? error.message : String(error), true);
    } finally {
      running = undefined;
      submitting = false;
      view.editor.disableSubmit = false;
      ui.requestRender();
    }
  }

  const removeListener = ui.addInputListener((data) => {
    if (isKeyRelease(data)) return;
    const editor = view.editor;
    const ctrlC = matchesKey(data, Key.ctrl("c"));
    if (ui.hasOverlay() && !(controller && ctrlC)) return;
    if (ctrlC && ui.hasActiveSelection()) {
      void ui.copyActiveSelectionToClipboard();
      ui.resetTextSelection();
    } else if (matchesKey(data, Key.ctrl("x"))) {
      if (controller) void inspectHistory(view, "timeline", true).catch((error) => chat.notice("Timeline", String(error), true));
      else if (!submitting) void submit("/timeline", true);
    } else if (matchesKey(data, Key.ctrl("p")) || (controller && matchesKey(data, Key.enter) && /^\/pin\s+\S/.test(editor.getText()))) {
      const draft = editor.getExpandedText();
      const instruction = draft.replace(/^\/pin\s+/, "").trim();
      if (!instruction) {
        if (!submitting) void submit(ctx.session.pins.size ? "/pins" : "/pin", true);
        else view.loader?.setMessage("Type an instruction, then press Ctrl+P");
      } else if (!pinning) {
        editor.setText("");
        pinning = view.pin(instruction).catch((error) => {
          if (!editor.getText()) editor.setText(draft);
          chat.notice("Pin", String(error), true);
        }).finally(() => {
          pinning = undefined;
          ui.requestRender();
        });
      }
    } else if (matchesKey(data, Key.ctrl("o"))) {
      chat.toggleTools();
    } else if (matchesKey(data, Key.ctrl("t"))) {
      view.showTasks = !view.showTasks;
    } else if (!submitting && matchesKey(data, Key.ctrl("g"))) {
      const draft = editor.getExpandedText();
      editor.setText(draft.startsWith("/goal ") ? draft.slice(6) : "/goal " + draft);
    } else if (!submitting && data === "?" && !editor.getText()) {
      void submit("/help", true);
    } else if (!submitting && matchesKey(data, Key.shift("tab"))) {
      void submit("/permissions", true);
    } else if (matchesKey(data, Key.escape) && editor.isShowingAutocomplete()) {
      return;
    } else if (controller && (matchesKey(data, Key.escape) || ctrlC)) {
      controller.abort();
      view.loader?.setMessage("Stopping");
    } else if (ctrlC && editor.getText()) {
      editor.setText("");
    } else if (ctrlC || (matchesKey(data, Key.ctrl("d")) && !editor.getText() && !submitting)) {
      quit();
    } else if (!submitting && matchesKey(data, Key.ctrl("l"))) {
      void submit("/model", true);
    } else if (!submitting && matchesKey(data, Key.ctrl("r"))) {
      void submit("/sessions", true);
    } else {
      return;
    }
    ui.requestRender();
    return { consume: true };
  });

  process.once("SIGINT", quit);
  process.once("SIGTERM", quit);
  try {
    ui.start();
    await closed;
  } finally {
    controller?.abort();
    await running?.catch(() => {});
    await pinning;
    view.stop();
    removeListener();
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
    ui.stop({ preserveScreen: true });
    if (!ctx.opts.logger) Object.assign(ctx.log, log);
    await Promise.allSettled(ctx.mcp.map((server) => server.close()));
  }
}
