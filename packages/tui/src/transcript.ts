import { Container, Markdown, Spacer, Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import { checkSummary, redactSecrets, sessionUsage, type CheckReport, type GoalState, type RunnerEvent, type SessionEvent } from "@h/core";
import { clean, line, type Theme } from "./theme.ts";

type Call = Pick<Extract<RunnerEvent, { kind: "tool-call" }>, "toolCallId" | "toolName" | "input">;

function isCall(part: unknown): part is Call {
  return !!part && typeof part === "object" && "type" in part && part.type === "tool-call"
    && "toolCallId" in part && typeof part.toolCallId === "string"
    && "toolName" in part && typeof part.toolName === "string" && "input" in part;
}

// Pi caches rendered rows. Reuse their styled versions while only the spinner or draft changes.
function messageRows(body: Text | Markdown, format: (row: string, index: number, width: number) => string) {
  let previous: readonly string[] | undefined;
  let lines: string[] = [];
  return {
    invalidate: () => body.invalidate(),
    render(width: number) {
      const rows = body.render(Math.max(1, width - 5));
      if (rows !== previous) {
        previous = rows;
        lines = rows.map((row, i) => format(row, i, width));
      }
      return lines;
    },
  };
}

class ToolBlock extends Container {
  output?: string;
  failed = false;

  constructor(readonly call: Call, private readonly theme: Theme, private readonly patterns: string[]) {
    super();
  }

  update(expanded: boolean) {
    this.clear();
    const c = this.theme;
    const args = this.call.input as Record<string, unknown> | null;
    const detail = args?.command ?? args?.path ?? args?.file_path ?? args?.pattern ?? args?.question ?? args?.description;
    const pending = this.output === undefined;
    const mark = pending ? c.warn("●") : this.failed ? c.error("×") : c.good("✓");
    const title = c.bold(line(this.call.toolName));
    const subject = typeof detail === "string" ? line(redactSecrets(detail, this.patterns)) : "";
    this.addChild(new TruncatedText(`${mark} ${title}  ${subject}`, 2, 0));
    if (expanded && args) {
      this.addChild(new Text(c.muted(redactSecrets(JSON.stringify(args, null, 2), this.patterns)), 4, 0));
    }
    if (!this.output) return;
    const lines = this.output.trimEnd().split("\n");
    if (!expanded) {
      const more = lines.length > 1 ? `  +${lines.length - 1} lines` : "";
      const preview = (this.failed ? c.error : c.muted)(`⎿  ${lines[0].trim()}${more}`);
      this.addChild(new TruncatedText(preview, 4, 0));
      return;
    }
    const output = lines.map((row) => {
      if (this.failed) return c.error(row);
      if (this.call.toolName === "edit" && row.startsWith("+")) return c.good(row);
      if (this.call.toolName === "edit" && row.startsWith("-")) return c.error(row);
      return row;
    });
    this.addChild(new Text(output.join("\n"), 4, 0));
  }
}

export class Transcript extends Container {
  private tools: ToolBlock[] = [];
  private pending = new Map<string, ToolBlock>();
  private reply?: Markdown;
  private replyText = "";
  expanded = false;
  inputTokens = 0;
  outputTokens = 0;
  cost = 0;
  unpriced = false;

  constructor(private readonly theme: Theme, private readonly patterns: string[]) {
    super();
  }

  get hasTools() {
    return this.tools.length > 0;
  }

  get usage() {
    const price = this.unpriced && !this.cost ? "unpriced" : `$${this.cost.toFixed(4)}${this.unpriced ? " + unpriced" : ""}`;
    return `${this.inputTokens.toLocaleString("en-US")} in  ${this.outputTokens.toLocaleString("en-US")} out  ${price}`;
  }

  addUsage(input: number, output: number, cost: number, unpriced = false) {
    this.inputTokens += input;
    this.outputTokens += output;
    this.cost += cost;
    this.unpriced ||= unpriced;
  }

  notice(title: string, text = "", error = false) {
    const c = this.theme;
    this.addChild(new Spacer(1));
    this.addChild(new Text((error ? c.error : c.accent)(c.bold(clean(title))), 2, 0));
    if (text) this.addChild(new Text(clean(redactSecrets(text, this.patterns)), 2, 0));
  }

  user(text: string) {
    this.endReply();
    this.addChild(new Spacer(1));
    const body = new Text(clean(redactSecrets(text, this.patterns)), 0, 0);
    const c = this.theme;
    this.addChild(messageRows(body, (row, i, width) => {
      // Pi uses OSC 133 boundaries for prompt navigation.
      const prefix = i === 0 ? "\x1b]133;A\x07 " + c.accent("❯") + " " : "   ";
      return truncateToWidth(prefix + c.prompt(" " + row + " "), width, "");
    }));
  }

  goal(state: GoalState) {
    this.endReply();
    const { phase, attempt, maxAttempts, message, status } = state;
    if (status !== "running") {
      const hint = status === "paused" ? "\nUse /continue to resume." : "";
      this.notice(`Goal ${status} · ${attempt}/${maxAttempts}${status === "paused" ? "" : " · /proof"}`, (message ?? "") + hint, status === "failed");
      return;
    }
    if (phase === "plan") this.user("/goal " + state.objective);
    const labels = { plan: "Plan", build: "Build", test: "Test", review: "Review" };
    const detail = phase === "test" ? state.testCommand : message;
    this.notice(`${labels[phase]} · attempt ${attempt}/${maxAttempts}`, detail?.slice(0, 560));
  }

  check(report: CheckReport) {
    const failed = report.exitCode !== 0 || report.timedOut;
    const title = `Check ${failed ? "failed" : "passed"} · ${report.elapsedMs} ms · /proof`;
    this.notice(title, [checkSummary(report), report.output.slice(-550)].filter(Boolean).join("\n"), failed);
  }

  delta(text: string) {
    if (!text) return;
    if (!this.reply) {
      this.addChild(new Spacer(1));
      const reply = new Markdown("", 0, 0, this.theme.markdown);
      this.reply = reply;
      this.addChild(messageRows(reply, (row, i) => (i === 0 ? " " + this.theme.accent("●") + "  " : "    ") + row));
    }
    this.replyText += clean(text);
    this.reply.setText(this.replyText);
  }

  endReply() {
    this.reply = undefined;
    this.replyText = "";
  }

  call(call: Call) {
    this.endReply();
    const block = new ToolBlock(call, this.theme, this.patterns);
    this.pending.set(call.toolCallId, block);
    this.tools.push(block);
    this.addChild(new Spacer(1));
    this.addChild(block);
    block.update(this.expanded);
    return block;
  }

  result(id: string, name: string, output: string, failed = false) {
    const block = this.pending.get(id) ?? this.call({ toolCallId: id, toolName: name, input: undefined });
    block.output = clean(redactSecrets(output, this.patterns));
    block.failed = failed;
    block.update(this.expanded);
    this.pending.delete(id);
  }

  toggleTools() {
    this.expanded = !this.expanded;
    for (const tool of this.tools) tool.update(this.expanded);
  }

  finish() {
    this.endReply();
    for (const [id, tool] of this.pending) this.result(id, tool.call.toolName, "No result recorded", true);
  }

  override clear() {
    super.clear();
    this.endReply();
    this.tools = [];
    this.pending.clear();
  }

  restore(events: SessionEvent[]) {
    this.clear();
    this.inputTokens = this.outputTokens = this.cost = 0;
    this.unpriced = false;
    const usage = sessionUsage(events);
    this.addUsage(usage.inputTokens, usage.outputTokens, usage.costUsd, usage.unpriced);
    let previous: SessionEvent | undefined;
    for (const event of events) {
      if (event.type === "message") {
        if (event.role === "user" && !event.meta?.internal) this.user(event.content);
        if (event.role === "assistant") {
          this.delta(event.content);
          this.endReply();
          for (const part of event.parts ?? []) if (isCall(part)) this.call(part);
        }
        if (event.role === "tool") {
          for (const part of event.content) this.result(part.toolCallId, part.toolName, part.text, part.isError);
        }
      } else if (event.type === "goal") {
        this.goal(event.state);
      } else if (event.type === "check" && !event.report.goalSeq) {
        this.check(event.report);
      } else if (event.type === "error" && !(previous?.type === "error" && previous.message === event.message)) {
        this.notice("Error", event.message, true);
      } else if (event.type === "compaction") {
        this.notice(`Context compacted · through event ${event.upToSeq}`);
      }
      previous = event;
    }
    this.finish();
  }
}
