import {
  fuzzyFilter, Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Component, type Focusable,
} from "@earendil-works/pi-tui";
import { checkSummary, inspectCheck, redactSecrets, type SessionEvent } from "@h/core";
import { price, readHistory, timeline, type Summary } from "./history.ts";
import { clean, line } from "./theme.ts";
import type { Workspace } from "./view.ts";

interface Entry {
  seq: number;
  ts: number;
  kind: string;
  title: string;
  cwd?: string;
  detail: string;
  load?: () => Promise<string>;
}

const passed = (event: Extract<SessionEvent, { type: "check" }>) => event.report.exitCode === 0 && !event.report.timedOut;

function describe(summary: Summary) {
  const { models, tools, checks, reviews, files, answer, compacted } = summary;
  return [
    models.join(" · "),
    `${summary.inputTokens} in   ${summary.outputTokens} out   ${price(summary)}`,
    compacted ? `Context compacted ×${compacted}` : "",
    [...tools].map(([tool, n]) => `${tool} ×${n}`).join("   "),
    ...files.map((file) => "  + " + file),
    ...checks.map((event) => `${passed(event) ? "PASS" : "FAIL"}  ${checkSummary(event.report)}`),
    ...reviews.map((event) => `${event.passed ? "PASS" : "FAIL"}  review · ${event.model}`),
    answer && "\n" + answer,
    ...summary.excerpts.map((text) => "\n" + text),
  ].filter(Boolean).join("\n");
}

function reports(view: Workspace, events: SessionEvent[]): Entry[] {
  const reviews = new Map<number, string>();
  for (const event of events) {
    if (event.type === "review") reviews.set(event.checkSeq, `${event.model}\n${event.text}`);
  }
  return events.filter((event) => event.type === "check").reverse().map((event) => {
    const { seq, ts, report } = event;
    const origin = report.attempt ? `Goal · attempt ${report.attempt}` : "Manual";
    const verdict = reviews.get(seq);
    return {
      seq, ts, kind: `${passed(event) ? "PASS" : "FAIL"} #${seq}`, title: report.command, cwd: report.cwd,
      detail: [`${origin} · ${report.elapsedMs} ms`, checkSummary(report), ...report.files.map((file) => file.path),
        report.output, verdict].join("\n"),
      async load() {
        const files = await inspectCheck(view.ctx.opts.cwd, report);
        const stale = files.filter(({ state }) => state !== "unchanged");
        const heading = stale.length ? `! ${stale.length}/${files.length} changed or unavailable` : "Recorded files · since check";
        return [
          `${origin} · ${report.elapsedMs} ms · ${report.timedOut ? "timed out" : `exit ${report.exitCode}`}`,
          "", heading,
          ...(files.length ? files.map(({ state, path }) => `${state === "unchanged" ? "✓" : "!"} ${state}  ${path}`)
            : ["No journaled files to compare."]),
          ...report.files.filter((file) => file.differsFromEdit).map((file) => `! Check used a different version than H's last edit · ${file.path}`),
          "", "Check output", report.output || "(no output)",
          ...(verdict ? ["", "Review at check time", verdict] : []),
        ].join("\n");
      },
    };
  });
}

/** Read-only snapshot. Selection only returns a checkpoint or stages a check in the editor. */
export async function inspectHistory(view: Workspace, mode: "timeline" | "proof", readOnly = false) {
  const { ui, c, ctx } = view;
  const events = await readHistory(ctx, ctx.session.id);
  if (ui.hasOverlay()) return;
  const proof = mode === "proof";
  const entries: Entry[] = proof ? reports(view, events) : timeline(events).map((row) => {
    const check = row.summary.checks.at(-1);
    const review = row.summary.reviews.at(-1);
    const mark = check ? (passed(check) && (!review || review.passed) ? "✓ " : "× ") : "";
    return { ...row, kind: mark + row.kind, detail: describe(row.summary) };
  });
  const title = proof ? "Check evidence" : "Timeline";
  if (!entries.length) {
    view.chat.notice(title, proof ? "Run /check or /goal to record a check." : "Send a prompt, start a goal or run /check first.");
    return;
  }
  const safe = (text: string) => clean(redactSecrets(text, ctx.opts.config.privacy.redactPatterns));
  const search = new Input({ prompt: "› ", placeholder: "Filter by task, file, model or output…", placeholderStyle: c.muted });
  let matches = entries, index = 0, offset = 0, height = 1, maxOffset = 0, listWidth = 0, start = 0, count = 0;
  let details = "", selection = 0;
  function select(next: number) {
    const version = ++selection;
    index = Math.max(0, Math.min(next, matches.length - 1));
    offset = 0;
    const entry = matches[index];
    details = entry?.load ? "Reading file status…" : safe(entry?.detail ?? "");
    if (entry?.load) {
      void entry.load().catch((error) => String(error)).then((text) => {
        if (version !== selection) return;
        details = safe(text);
        ui.requestRender();
      });
    }
  }
  select(0);
  return new Promise<Entry | undefined>((resolve) => {
    function close(entry?: Entry) {
      selection++;
      handle.hide();
      resolve(entry);
    }
    function scroll(lines: number) {
      offset = Math.max(0, Math.min(offset + lines, maxOffset));
    }
    const panel: Component & Focusable = {
      get focused() { return search.focused; },
      set focused(value) { search.focused = value; },
      invalidate() { search.invalidate(); },
      handleInput(data) {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return close();
        if (matchesKey(data, Key.up)) return select(index - 1);
        if (matchesKey(data, Key.down)) return select(index + 1);
        if (matchesKey(data, Key.pageUp)) return scroll(-height);
        if (matchesKey(data, Key.pageDown)) return scroll(height);
        if (proof && matchesKey(data, Key.ctrl("r"))) return select(index);
        if (matchesKey(data, Key.enter)) {
          if (matches[index]) close(readOnly ? undefined : matches[index]);
          return;
        }
        const previous = search.getValue();
        search.handleInput(data);
        if (previous !== search.getValue()) {
          matches = fuzzyFilter(entries, search.getValue(), (row) => `${row.kind} ${row.title} ${row.detail}`);
          select(0);
        }
      },
      handleMouse(event) {
        const row = event.y - 3;
        const list = listWidth ? event.x <= listWidth + 2 : row < count;
        if (event.type === "wheel") {
          const delta = event.wheelDelta ?? 0;
          if (list) select(index + Math.sign(delta));
          else scroll(delta);
        } else if (event.type === "press" && list && row >= 0 && row < count && start + row < matches.length) select(start + row);
        return { handled: true };
      },
      render(width) {
        const inner = Math.max(1, width - 4);
        const pad = (s: string, size = inner) => truncateToWidth(s, size, "…", true);
        const rule = (size: number) => c.rule("─".repeat(Math.max(0, size)));
        const edge = c.copper("│");
        const room = Math.max(2, Math.min(28, ui.terminal.rows - 7));
        const split = inner >= 72;
        listWidth = split ? Math.min(48, Math.floor(inner * 0.41)) : 0;
        count = split ? room : Math.min(4, Math.floor(room / 3), matches.length);
        height = split ? room : room - count - 1;
        start = Math.max(0, Math.min(matches.length - count, index - Math.floor(count / 2)));
        const selected = matches[index];
        const right = split ? inner - listWidth - 3 : inner;
        const rows = selected ? [
          ...wrapTextWithAnsi(c.bold(safe(selected.title)), right),
          c.muted(`#${selected.seq}  ·  ${new Date(selected.ts).toLocaleString()}`), "",
          ...wrapTextWithAnsi(details, right).map((row) => /^(✓|PASS|\+)/.test(row) ? c.good(row) : /^(!|FAIL|-)/.test(row) ? c.error(row) : row),
        ] : [c.muted("No matches")];
        maxOffset = Math.max(0, rows.length - height);
        offset = Math.min(maxOffset, offset);
        const left = Array.from({ length: count }, (_, i) => {
          const entry = matches[start + i];
          const size = listWidth || inner;
          if (!entry) return " ".repeat(size);
          const tone = /^(FAIL|×)/.test(entry.kind) ? c.error : /^(PASS|✓)/.test(entry.kind) ? c.good : c.violet;
          const row = tone(entry.kind) + "  " + line(safe(entry.title));
          return index === start + i ? c.prompt(pad(c.accent("❯ ") + row, size)) : pad("  " + row, size);
        });
        const preview = Array.from({ length: height }, (_, i) => pad(rows[offset + i] ?? "", right));
        const body = split ? left.map((row, i) => row + " " + c.rule("│") + " " + preview[i]) : [...left, rule(inner), ...preview];
        const header = truncateToWidth(` H  /  ${title}   ${matches.length ? index + 1 : 0} of ${matches.length} `, inner, "…");
        const action = readOnly ? "snapshot" : proof ? "Enter stage check" : "Enter fork here";
        const range = maxOffset ? `  ${offset + 1}–${offset + height}/${rows.length}` : "";
        const refresh = proof ? "  Ctrl+R refresh" : "";
        const hint = inner >= 82 ? `${action}  ↑↓ select  PgUp/Dn details${refresh}  Esc close${range}`
          : inner >= 42 ? `${action}  ↑↓  PgUp/Dn  Esc${range}` : `${action}  Esc`;
        return [
          c.copper("╭─") + c.bold(c.accent(header)) + rule(inner - visibleWidth(header)) + c.copper("─╮"),
          ...[...search.render(inner), rule(inner), ...body, c.muted(hint)].map((s) => edge + " " + pad(s) + " " + edge),
          c.copper("╰") + rule(inner + 2) + c.copper("╯"),
        ].map((row) => truncateToWidth(row, width, ""));
      },
    };
    const handle = ui.showOverlay(panel, { width: "100%", margin: { top: 1, bottom: 1 }, anchor: "center" });
  });
}
