import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { VERSION } from "@h/core";
import { line, type Theme } from "./theme.ts";

interface Welcome {
  cwd: string;
  branch: string;
  model?: string;
  title: string;
  recent: { label: string; updated: number }[];
  tools: number;
  skills: number;
}

const monogram = [
  "  ___      ___ ",
  " /__/|    /__/|",
  "|##| |___|##| |",
  "|##|/____|##| |",
  "|###########| |",
  "|##| |   |##| |",
  "|__|/    |__|/ ",
];

function center(text: string, width: number) {
  const clipped = truncateToWidth(text, width, "…");
  const gap = Math.max(0, width - visibleWidth(clipped));
  return " ".repeat(Math.floor(gap / 2)) + clipped + " ".repeat(Math.ceil(gap / 2));
}

function age(updated: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - updated) / 60000));
  if (!minutes) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function welcome(width: number, rows: number, c: Theme, info: Welcome): string[] {
  const size = Math.min(116, width - 2);
  const x = " ".repeat(Math.max(0, Math.floor((width - size) / 2)));
  const heading = c.bold(c.accent(" H ")) + c.muted(`Coding Harness  v${VERSION} `);
  const model = info.model ? c.bold(line(info.model)) : c.warn("Choose a model with Ctrl+L");
  const logo = monogram.map((row) => row.split(/(#+|_+)/).map((part) =>
    part.startsWith("#") ? c.bold(c.accent(part)) : part.startsWith("_") ? c.amber(part) : c.copper(part)).join(""));
  if (size < 42 || rows < 15) {
    const body = rows >= 14 ? [c.accent("|_| |_|"), c.accent("|_____|"), c.accent("|_| |_|"), ""] : [];
    return ["", ...body, heading, model, c.muted("/goal  ·  ? shortcuts")].map((s) => center(s, width));
  }
  const rule = (length: number) => c.copper("─".repeat(Math.max(0, length)));
  const bar = c.copper("│");
  const top = c.copper("╭─") + heading + rule(size - visibleWidth(heading) - 3) + c.copper("╮");
  const folder = (space: number) => {
    const length = visibleWidth(info.cwd);
    return c.muted(length <= space ? info.cwd : "…" + sliceByColumn(info.cwd, length - space + 1, space - 1));
  };
  const branch = info.branch ? c.violet(info.branch) : "";
  const shortcut = (key: string, action: string) => c.accent(key.padEnd(11)) + action;
  if (size < 76 || rows < 21) {
    const right = [c.bold(info.title), model, folder(size - 23), branch, "", shortcut("/goal", "Autonomy"), shortcut("Ctrl+R", "Sessions")];
    const body = logo.map((row, i) => bar + "  " + row + "   " + truncateToWidth(right[i], size - 23, "…", true) + " " + bar);
    return [top, ...body, c.copper("╰") + rule(size - 2) + c.copper("╯")].map((row) => x + row);
  }

  const leftWidth = Math.min(48, Math.floor(size * 0.43));
  const rightWidth = size - leftWidth - 3;
  const inner = rightWidth - 4;
  const left = [
    "", c.bold(info.title), "", ...logo, "", model, folder(leftWidth - 4), branch, "",
  ];
  const section = (text: string) => c.bold(c.amber(text));
  const right = [
    "", section("Get started"),
    shortcut("/goal", "Plan, build, test, review"),
    shortcut("Ctrl+X", "Timeline and branches"),
    shortcut("Ctrl+P", "Pin a draft mid-run"),
    shortcut("/continue", "Resume a paused goal"),
    shortcut("/proof", "Inspect checks and files"),
    c.rule("─".repeat(inner)), section("Recent sessions"),
  ];
  for (const { label, updated } of info.recent) {
    const time = age(updated);
    right.push(truncateToWidth(label, inner - time.length - 2, "…", true) + "  " + c.muted(time));
  }
  if (!info.recent.length) right.push(c.muted("No previous sessions here"));
  while (right.length < 12) right.push("");
  right.push("", c.muted(`${info.tools} tools · ${info.skills} skills · `) + c.accent("Ctrl+R ") + "sessions");
  const body = left.map((row, i) =>
    bar + " " + center(row, leftWidth - 2) + " " + bar + "  " + truncateToWidth(right[i] ?? "", inner, "…", true) + "  " + bar);
  const bottom = c.copper("╰") + rule(leftWidth) + c.copper("┴") + rule(rightWidth) + c.copper("╯");
  return [top, ...body, bottom].map((row) => x + row);
}
