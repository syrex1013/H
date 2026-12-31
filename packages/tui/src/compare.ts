import { truncateToWidth } from "@earendil-works/pi-tui";
import { redactSecrets } from "@h/core";
import { compareHistory, price, readHistory, type Summary } from "./history.ts";
import { line } from "./theme.ts";
import type { Workspace } from "./view.ts";

export async function compareWith(view: Workspace, id: string) {
  const { ctx, c, chat } = view;
  const read = async (id: string) => ({
    id, title: ctx.session.store.getSession(id)?.title || id, events: await readHistory(ctx, id),
  });
  const [current, other] = await Promise.all([read(ctx.session.id), read(id)]);
  const { shared, left, right } = compareHistory(current, other);
  const safe = (text: string) => line(redactSecrets(text, ctx.opts.config.privacy.redactPatterns));
  const card = (name: string, summary: Summary, peer: Summary) => {
    const { checks, reviews, files, models, outcome, calls, failures, inputTokens, outputTokens } = summary;
    const passed = checks.filter(({ report }) => !report.exitCode && !report.timedOut).length;
    const unique = files.filter((file) => !peer.files.includes(file));
    const metric = (label: string, value: string) => c.muted(label.padEnd(10)) + value;
    return [
      c.bold(safe(name)),
      metric("Models", safe(models.join(", ")) || "—"),
      metric("Goal", outcome || "—"),
      metric("Checks", !checks.length ? "—" : (passed === checks.length ? c.good : c.warn)(`${passed}/${checks.length} passed`)),
      metric("Reviews", reviews.length ? `${reviews.filter((r) => r.passed).length}/${reviews.length} passed` : "—"),
      metric("Tools", `${calls} call${calls === 1 ? "" : "s"} · ${failures} error${failures === 1 ? "" : "s"}`),
      metric("Tokens", `${inputTokens} in · ${outputTokens} out`),
      metric("Estimate", price(summary)),
      metric("Files", `${files.length} edited · ${unique.length} unique`),
      ...unique.slice(0, 8).map((file) => c.violet("  + ") + safe(file)),
      ...(unique.length > 8 ? [c.muted(`  … ${unique.length - 8} more`)] : []),
    ];
  };
  const a = card(`Here · ${current.title}`, left, right);
  const b = card(`Other · ${other.title}`, right, left);
  chat.notice("Session comparison", shared ? `After event #${shared} · shared history excluded` : "Full histories · no shared checkpoint");
  chat.addChild({
    invalidate() {},
    render(width) {
      const inner = Math.max(1, width - 4);
      if (inner < 68) return [...a, "", ...b].map((s) => truncateToWidth("  " + s, width, "…"));
      const size = Math.floor((inner - 3) / 2);
      const cell = (s?: string) => truncateToWidth(s || "", size, "…", true);
      const border = c.rule("─".repeat(size));
      return [`  ${border}─┬─${border}`, ...Array.from({ length: Math.max(a.length, b.length) },
        (_, i) => `  ${cell(a[i])} ${c.rule("│")} ${cell(b[i])}`)];
    },
  });
}
