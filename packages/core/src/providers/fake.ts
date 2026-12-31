import type { LanguageModel } from "ai";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";

export type FakeTurn = { text: string } | { toolCalls: { toolName: string; input: unknown }[] };

let callCounter = 0;

/**
 * Scripted LanguageModelV4 for tests: each `doStream` call consumes the next
 * turn. Tool calls stream as tool-input-start/delta/end + tool-call, exactly
 * like real providers (JSON-encoded input).
 */
export class FakeLanguageModel implements LanguageModelV4 {
  readonly provider = "fake";
  readonly specificationVersion = "v4" as const;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  private turnIndex = 0;
  /** Record of prompts received, for assertions. */
  calls: { prompt: LanguageModelV4Prompt; toolChoice: LanguageModelV4CallOptions["toolChoice"] }[] = [];

  constructor(
    readonly modelId: string,
    private turns: FakeTurn[],
    private opts: { usage?: { input: number; output: number } } = {},
  ) {}

  async doStream(callOptions: LanguageModelV4CallOptions) {
    const turn = this.turns[Math.min(this.turnIndex, this.turns.length - 1)];
    this.turnIndex += 1;
    this.calls.push({ prompt: callOptions.prompt, toolChoice: callOptions.toolChoice });
    const parts: LanguageModelV4StreamPart[] = [];
    const emitted: { toolCallId: string; toolName: string; input: string }[] = [];
    if ("toolCalls" in turn) {
      for (const tc of turn.toolCalls) {
        const id = `fakecall_${++callCounter}`;
        emitted.push({
          toolCallId: id,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input ?? {}),
        });
      }
    }
    parts.push({ type: "stream-start", warnings: [] });
    if ("text" in turn && turn.text.length > 0) {
      parts.push({ type: "text-start", id: `txt_${callCounter}` });
      parts.push({ type: "text-delta", id: `txt_${callCounter}`, delta: turn.text });
      parts.push({ type: "text-end", id: `txt_${callCounter}` });
    }
    for (const call of emitted) {
      parts.push({ type: "tool-input-start", id: call.toolCallId, toolName: call.toolName });
      parts.push({ type: "tool-input-delta", id: call.toolCallId, delta: call.input });
      parts.push({ type: "tool-input-end", id: call.toolCallId });
      parts.push({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input });
    }
    const inputTok = this.opts.usage?.input ?? 100;
    const outputTok = this.opts.usage?.output ?? 20;
    parts.push({
      type: "finish",
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: inputTok, noCache: inputTok, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: outputTok, text: outputTok, reasoning: 0 },
      },
    });
    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start: (controller) => {
        for (const p of parts) controller.enqueue(p);
        controller.close();
      },
    });
    return { stream, warnings: [] };
  }

  async doGenerate(callOptions: LanguageModelV4CallOptions) {
    const turn = this.turns[Math.min(this.turnIndex, this.turns.length - 1)];
    this.turnIndex += 1;
    this.calls.push({ prompt: callOptions.prompt, toolChoice: callOptions.toolChoice });
    const content: LanguageModelV4Content[] = [];
    if ("text" in turn && turn.text) content.push({ type: "text", text: turn.text });
    if ("toolCalls" in turn) {
      for (const tc of turn.toolCalls) {
        content.push({
          type: "tool-call",
          toolCallId: `fakecall_${++callCounter}`,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input ?? {}),
        });
      }
    }
    const input = this.opts.usage?.input ?? 100;
    const output = this.opts.usage?.output ?? 20;
    return {
      content,
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: {
        inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: output, text: output, reasoning: 0 },
        totalTokens: input + output,
      },
      warnings: [],
    };
  }
}

export function createFakeModel(modelId: string, turns: FakeTurn[], opts: { usage?: { input: number; output: number } } = {}) {
  return new FakeLanguageModel(modelId, turns, opts) as unknown as LanguageModel;
}
