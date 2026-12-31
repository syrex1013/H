import {
  indexedColor, styleText, stripTerminalSequences, truncateToWidth, visibleWidth,
  type EditorTheme, type MarkdownTheme, type TextStyle,
} from "@earendil-works/pi-tui";

// Keep line breaks, but never let transcript content control the terminal.
export function clean(text: string): string {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

export function line(text: string): string {
  return clean(text).replace(/\s+/g, " ").trim();
}

export function columns(width: number, left: string, right: string): string {
  const available = width - visibleWidth(right) - 6;
  if (available < 6) return truncateToWidth(`  ${left}`, width, "…");
  const start = truncateToWidth(left, available, "…");
  return `  ${start}${" ".repeat(available - visibleWidth(start) + 2)}${right}  `;
}

export function createTheme(name?: string) {
  const light = name === "light";
  const paint = (style: TextStyle) => (text: string) =>
    process.env.NO_COLOR || name === "mono" ? text : styleText(text, style, "256color");
  const color = (darkIndex: number, lightIndex: number) => paint({ fg: indexedColor(light ? lightIndex : darkIndex) });
  const accent = color(209, 166);
  const amber = color(222, 130);
  const copper = color(137, 173);
  const violet = color(153, 61);
  const muted = color(247, 241);
  const rule = color(241, 249);
  const good = color(114, 28);
  const warn = color(215, 130);
  const error = color(203, 160);
  const bold = paint({ bold: true });
  const prompt = paint({ bg: indexedColor(light ? 255 : 236) });
  const editor: EditorTheme = {
    borderColor: rule,
    selectList: {
      selectedPrefix: accent,
      selectedText: (s) => bold(accent(s)),
      description: muted,
      scrollInfo: muted,
      noMatch: muted,
    },
  };
  const markdown: MarkdownTheme = {
    heading: (s) => bold(accent(s)),
    link: accent, linkUrl: muted, code: violet, codeBlock: (s) => s,
    codeBlockBorder: muted, quote: muted, quoteBorder: accent, hr: rule, listBullet: accent,
    bold, italic: paint({ italic: true }), strikethrough: paint({ strikethrough: true }),
    underline: paint({ underline: true }),
  };
  return { accent, amber, copper, violet, muted, rule, good, warn, error, bold, prompt, editor, markdown };
}

export type Theme = ReturnType<typeof createTheme>;
