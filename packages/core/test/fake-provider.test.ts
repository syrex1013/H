import { describe, expect, it } from "bun:test";
import { streamText } from "ai";
import { createFakeModel } from "../src/providers/fake.ts";

describe("FakeLanguageModel", () => {
  it("streams text deltas through streamText", async () => {
    const model = createFakeModel("fake/test-model", [{ text: "hello world" }]);
    const result = streamText({ model, prompt: "hi" });
    const chunks: string[] = [];
    for await (const delta of result.textStream) chunks.push(delta);
    expect(chunks.join("")).toBe("hello world");
    expect(await result.finishReason).toBe("stop");
    expect((await result.usage).inputTokens).toBe(100);
  });

  it("emits tool-call parts with JSON input", async () => {
    const model = createFakeModel("fake/tools", [{ toolCalls: [{ toolName: "read", input: { path: "/tmp/x" } }] }]);
    const result = streamText({ model, prompt: "use a tool" });
    const parts: Array<{ type: string }> = [];
    for await (const part of result.fullStream) parts.push(part);
    const toolCall = parts.find((p) => p.type === "tool-call") as { toolName: string; input: unknown } | undefined;
    expect(toolCall).toBeDefined();
    expect(toolCall!.toolName).toBe("read");
    expect(toolCall!.input).toEqual({ path: "/tmp/x" });
  });
});
