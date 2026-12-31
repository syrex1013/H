import { describe, expect, it } from "bun:test";
import { Governor } from "../src/agent/governor.ts";

describe("Governor", () => {
  it("warns then stops on repeated identical failures", () => {
    const g = new Governor({ maxRepeats: 2, maxRepeatsToStop: 3, maxConsecutive: 6 });
    expect(g.record("bash", { command: "false" }, false).action).toBe("ok");
    expect(g.record("bash", { command: "false" }, false).action).toBe("warn");
    expect(g.record("bash", { command: "false" }, false).action).toBe("stop");
  });

  it("resets a signature after success", () => {
    const g = new Governor({ maxRepeats: 2, maxRepeatsToStop: 3 });
    g.record("edit", { path: "a" }, false);
    expect(g.record("edit", { path: "a" }, true).action).toBe("ok");
    expect(g.record("edit", { path: "a" }, false).action).toBe("ok");
  });
});
