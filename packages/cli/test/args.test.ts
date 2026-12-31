import { describe, expect, it } from "bun:test";
import { parseArgs } from "../src/index.ts";

describe("parseArgs", () => {
  it("parses -p, --model, --json", () => {
    const f = parseArgs(["-p", "hi", "--model", "fake/m", "--json"]);
    expect(f.prompt).toBe("hi");
    expect(f.model).toBe("fake/m");
    expect(f.json).toBe(true);
  });

  it("treats positional args as the prompt", () => {
    const f = parseArgs(["run", "the", "tests"]);
    expect(f.prompt).toBe("run the tests");
  });

  it("reads stdin marker", () => {
    expect(parseArgs(["-p", "-"]).prompt).toBe("-");
  });

  it("parses modes and continue flags", () => {
    const f = parseArgs(["--yolo", "--continue", "--max-steps", "8"]);
    expect(f.yolo).toBe(true);
    expect(f.continueLast).toBe(true);
    expect(f.maxSteps).toBe(8);
    expect(parseArgs(["--permission-mode", "acceptEdits"]).permissionMode).toBe("acceptEdits");
    expect(parseArgs(["doctor"]).command).toBe("doctor");
  });

  it("rejects unknown flags", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown flag/);
  });

  it("parses goal limits, custom checks and explicit resume", () => {
    expect(parseArgs(["goal", "finish", "migration", "--max-attempts", "4", "--test-command", "bun test src"]))
      .toMatchObject({ command: "goal", goal: "finish migration", maxAttempts: 4, testCommand: "bun test src" });
    expect(parseArgs(["goal", "-c"])).toMatchObject({ command: "goal", continueLast: true });
    expect(parseArgs(["goal", "-r", "s_abc"])).toMatchObject({ command: "goal", resume: "s_abc" });
    expect(() => parseArgs(["--max-attempts", "-1"])).toThrow("positive integer");
    expect(() => parseArgs(["--max-steps", "2.5"])).toThrow("positive integer");
    expect(() => parseArgs(["--test-command", " "])).toThrow("requires a command");
    expect(() => parseArgs(["--goal"])).toThrow("requires an objective");
  });
});
