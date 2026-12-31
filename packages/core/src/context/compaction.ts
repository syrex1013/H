import type { ModelMessage } from "ai";
import { estimateTokens } from "./tokens.ts";

export interface CompactionResult {
  summary: string;
  inputTokens: number;
}

/**
 * Compact messages into a summary using a fast model when provided, else a
 * deterministic extractive fallback. Never throws.
 */
export async function compact(
  messages: ModelMessage[],
  opts: { model?: { doGenerate: (o: unknown) => Promise<unknown> }; maxTokens?: number } = {},
): Promise<CompactionResult> {
  const text = messagesToText(messages);
  if (opts.model) {
    try {
      const result = (await opts.model.doGenerate({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: `Summarize this conversation for continuation. Keep decisions, file paths, names, open questions, and next steps. Be terse.\n\n${text}` }],
          },
        ],
        temperature: 0,
        maxTokens: opts.maxTokens ?? 800,
      })) as { text?: string | { toString(): string } };
      const summary = typeof result.text === "string" ? result.text : result.text ? String(result.text) : "";
      if (summary.trim()) return { summary: summary.slice(0, 4000), inputTokens: estimateTokens(text) };
    } catch {
      // fall through to extractive
    }
  }
  return { summary: extractive(text), inputTokens: estimateTokens(text) };
}

function messagesToText(messages: ModelMessage[]): string {
  return messages
    .map((m) => {
      const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `${m.role}: ${content}`;
    })
    .join("\n")
    .slice(0, 60_000);
}

function extractive(text: string): string {
  const lines = text.split("\n");
  const keep: string[] = [];
  let budget = 2000;
  for (const line of lines) {
    if (budget <= 0) break;
    if (/^(user|assistant):/.test(line)) {
      keep.push(line.slice(0, 200));
      budget -= 60;
    }
  }
  return keep.join("\n") || text.slice(0, 1000);
}
