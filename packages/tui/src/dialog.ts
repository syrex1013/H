import {
  fuzzyFilter, Input, Key, matchesKey, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Component, type Focusable, type SelectItem, type TUI,
} from "@earendil-works/pi-tui";
import { clean, line, type Theme } from "./theme.ts";

interface DialogOptions {
  title: string;
  message?: string;
  items?: SelectItem[];
  selected?: string;
  search?: boolean;
  placeholder?: string;
  hint?: string;
  signal?: AbortSignal;
}

export function dialog(ui: TUI, c: Theme, options: DialogOptions): Promise<string | undefined> {
  const { signal, title, message, search } = options;
  if (signal?.aborted) return Promise.resolve(undefined);
  const items = options.items?.map((item) => ({
    ...item, label: line(item.label), description: item.description && line(item.description),
  }));
  const input = items && !search ? undefined : new Input({
    prompt: "› ", placeholder: options.placeholder ?? (search ? "Filter…" : "Type your answer…"), placeholderStyle: c.muted,
  });
  return new Promise((resolve) => {
    const cancel = () => finish();
    function finish(value?: string) {
      signal?.removeEventListener("abort", cancel);
      handle.hide();
      resolve(value);
    }

    let list: SelectList | undefined;
    let listHeight = 0;
    let listRow = 0;
    let offset = 0;
    let maxOffset = 0;
    let pageSize = 1;
    function populate(height: number, selected?: string) {
      if (!items) return;
      listHeight = height;
      const query = input?.getValue().trim();
      const matches = query ? fuzzyFilter(items, query, (item) => `${item.label} ${item.description ?? ""} ${item.value}`) : items;
      list = new SelectList(matches, height, c.editor.selectList, { minPrimaryColumnWidth: 14, maxPrimaryColumnWidth: 42 });
      list.setSelectedIndex(matches.findIndex((item) => item.value === selected));
      list.onSelect = (item) => finish(item.value);
      list.onCancel = cancel;
    }
    populate(5, options.selected);

    const panel: Component & Focusable = {
      get focused() { return input?.focused ?? false; },
      set focused(focused) { if (input) input.focused = focused; },
      invalidate() { input?.invalidate(); list?.invalidate(); },
      handleInput(data) {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return cancel();
        if (maxOffset && (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown))) {
          offset = Math.max(0, Math.min(maxOffset, offset + (matchesKey(data, Key.pageUp) ? -pageSize : pageSize)));
          return;
        }
        if (items && (!input || [Key.up, Key.down, Key.pageUp, Key.pageDown, Key.enter].some((key) => matchesKey(data, key)))) {
          list?.handleInput(data);
        } else if (input) {
          const previous = input.getValue();
          input.handleInput(data);
          if (previous !== input.getValue()) populate(listHeight);
        }
      },
      handleMouse(event) {
        if (event.type === "wheel" && maxOffset) {
          offset = Math.max(0, Math.min(maxOffset, offset + (event.wheelDelta ?? 0)));
          return { handled: true };
        }
        const local = { ...event, x: event.x - 2, width: event.width - 4, y: event.y - listRow };
        if (input && local.y === -1) return input.handleMouse({ ...local, y: 0, height: 1 });
        if (list && local.y >= 0 && local.y < listHeight) return list.handleMouse({ ...local, height: listHeight });
        return { handled: true };
      },
      render(width) {
        const inner = Math.max(1, width - 4);
        const rows = ui.terminal.rows;
        const body = message ? wrapTextWithAnsi(clean(message), inner) : [];
        const room = Math.max(1, rows - 4 - Number(!!input));
        const count = Math.min(body.length, Math.max(1, room - Math.min(3, items?.length ?? 0)));
        pageSize = Math.max(1, count - 1);
        maxOffset = body.length - count;
        offset = Math.min(offset, maxOffset);
        const content = body.slice(offset, offset + count);
        if (input) content.push(...input.render(inner));
        listRow = content.length + 1;
        const height = Math.max(1, Math.min(10, room - count - 1));
        if (items && height !== listHeight) populate(height, list?.getSelectedItem()?.value ?? options.selected);
        if (list) {
          if (list.getSelectedItem()) content.push(...list.render(inner));
          else content.push(c.muted("  No matches"));
        }
        const hint = maxOffset ? `PgUp/PgDn  ${offset + 1}–${offset + count}/${body.length}   ${options.hint ?? "Esc cancel"}`
          : options.hint ?? (items ? "Enter select   Esc cancel" : "Enter confirm   Esc cancel");
        const label = truncateToWidth(` ${line(title)} `, inner, "…");
        const edge = c.rule("│");
        return [
          c.rule("╭─") + c.accent(c.bold(label)) + c.rule("─".repeat(inner - visibleWidth(label)) + "─╮"),
          ...[...content, c.muted(hint)].map((s) => edge + " " + truncateToWidth(s, inner, "…", true) + " " + edge),
          c.rule("╰" + "─".repeat(inner + 2) + "╯"),
        ].map((row) => truncateToWidth(row, width, ""));
      },
    };
    if (input && !items) input.onSubmit = (value) => finish(value.trim());
    const handle = ui.showOverlay(panel, { width: 76, margin: { left: 1, right: 1 }, anchor: "center" });
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
