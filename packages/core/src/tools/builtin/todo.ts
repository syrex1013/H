import { z } from "zod";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HTool, ToolContext } from "../types.ts";
import { toolText, toolError } from "../types.ts";

export interface TodoItem {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done";
  note?: string;
}

function todoFile(ctx: ToolContext): string {
  return join(ctx.cwd, ".h", "todos.json");
}

export function readTodos(ctx: ToolContext): TodoItem[] {
  const f = todoFile(ctx);
  if (!existsSync(f)) return [];
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeTodos(ctx: ToolContext, todos: TodoItem[]): void {
  const f = todoFile(ctx);
  mkdirSync(f.slice(0, f.lastIndexOf("/")), { recursive: true });
  writeFileSync(f, `${JSON.stringify(todos, null, 2)}\n`, "utf8");
}

const inputSchema = z.object({
  action: z.enum(["list", "add", "update", "remove"]).optional(),
  id: z.string().optional(),
  title: z.string().optional(),
  status: z.enum(["pending", "in_progress", "done"]).optional(),
  note: z.string().optional(),
  todos: z
    .array(
      z.object({
        id: z.string().optional(),
        content: z.string().optional(),
        title: z.string().optional(),
        status: z.enum(["pending", "in_progress", "completed", "done"]).optional(),
      }),
    )
    .optional()
    .describe("Claude TodoWrite: replace the whole checklist"),
});

export const todoTool: HTool = {
  name: "todo",
  description:
    "Track the current task list for the user-visible todo file (.h/todos.json). Use add when starting multi-step work, update to change status, list to see current state.",
  category: "meta",
  inputSchema,
  run: (raw, ctx) => {
    const input = raw as z.infer<typeof inputSchema>;
    if (input.todos) {
      const next: TodoItem[] = input.todos.map((t, i) => ({
        id: t.id ?? `t${i + 1}`,
        title: t.title ?? t.content ?? "",
        status: t.status === "completed" ? "done" : ((t.status as TodoItem["status"]) ?? "pending"),
      }));
      writeTodos(ctx, next);
      return toolText(next.map((t) => `${t.status === "done" ? "[x]" : "[ ]"} ${t.id} ${t.title}`).join("\n") || "(cleared)");
    }
    const todos = readTodos(ctx);
    switch (input.action ?? "list") {
      case "list": {
        if (todos.length === 0) return toolText("(no todos; use action=add to create one)");
        const lines = todos.map((t) => {
          const mark = t.status === "done" ? "[x]" : t.status === "in_progress" ? "[~]" : "[ ]";
          const note = t.note ? ` — ${t.note}` : "";
          return `${mark} ${t.id} ${t.title}${note}`;
        });
        return toolText(lines.join("\n"), { count: todos.length });
      }
      case "add": {
        if (!input.title) return toolError("todo add requires `title`");
        const next = todos.reduce((n, t) => Math.max(n, Number(t.id.replace(/^t/, "")) || 0), 0) + 1;
        const item: TodoItem = { id: `t${next}`, title: input.title, status: "pending", note: input.note };
        writeTodos(ctx, [...todos, item]);
        return toolText(`added ${item.id}: ${item.title}`, { id: item.id });
      }
      case "update": {
        const t = todos.find((x) => x.id === input.id);
        if (!t) return toolError(`todo update: no todo with id ${input.id}`);
        if (input.title !== undefined) t.title = input.title;
        if (input.status !== undefined) t.status = input.status;
        if (input.note !== undefined) t.note = input.note;
        writeTodos(ctx, todos);
        return toolText(`${t.id}: ${t.status} — ${t.title}`);
      }
      case "remove": {
        const idx = todos.findIndex((x) => x.id === input.id);
        if (idx === -1) return toolError(`todo remove: no todo with id ${input.id}`);
        const [removed] = todos.splice(idx, 1);
        writeTodos(ctx, todos);
        return toolText(`removed ${removed.id}: ${removed.title}`);
      }
      default:
        return toolError("todo: unsupported action");
    }
  },
};
