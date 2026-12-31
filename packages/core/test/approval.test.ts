import { describe, expect, it } from "bun:test";
import { ApprovalManager } from "../src/approval/manager.ts";

function req(overrides: Partial<{ tool: string; title: string; command: string }> = {}) {
  return { tool: "bash", title: "bash: ls", command: "ls", ...overrides };
}

describe("ApprovalManager", () => {
  it("yolo allows everything", async () => {
    const m = new ApprovalManager({ mode: "yolo", allow: [], deny: [] });
    expect((await m.decide(req())).verdict).toBe("allow");
    expect((await m.decide({ tool: "write", title: "w" })).verdict).toBe("allow");
  });

  it("plan mode denies all non-read tools", async () => {
    const m = new ApprovalManager({ mode: "plan", allow: [], deny: [] });
    expect((await m.decide({ tool: "read", title: "r" })).verdict).toBe("allow");
    expect((await m.decide({ tool: "Read", title: "r" })).verdict).toBe("allow");
    expect((await m.decide({ tool: "write", title: "w" })).verdict).toBe("deny");
  });

  it("acceptEdits allows file writes without asking", async () => {
    const m = new ApprovalManager({ mode: "acceptEdits", allow: [], deny: [] });
    expect((await m.decide({ tool: "Write", title: "w" })).verdict).toBe("allow");
    expect((await m.decide({ tool: "bash", title: "b", command: "ls" })).verdict).toBe("deny");
  });

  it("default mode asks for mutating tools and honors the answer", async () => {
    let answer: "yes" | "no" = "yes";
    const m = new ApprovalManager({ mode: "default", allow: [], deny: [], ask: async () => answer });
    expect((await m.decide({ tool: "write", title: "w" })).verdict).toBe("allow");
    answer = "no";
    const m2 = new ApprovalManager({ mode: "default", allow: [], deny: [], ask: async () => answer });
    expect((await m2.decide({ tool: "write", title: "w" })).verdict).toBe("deny");
  });

  it("without an ask handler, default mode denies with a clear reason", async () => {
    const m = new ApprovalManager({ mode: "default", allow: [], deny: [] });
    const d = await m.decide({ tool: "write", title: "w" });
    expect(d.verdict).toBe("deny");
    expect(d.reason).toContain("headless");
  });

  it("honors allow prefixes and deny lists", async () => {
    const m = new ApprovalManager({ mode: "default", allow: ["bash:git "], deny: ["bash:rm "] });
    expect((await m.decide(req({ command: "git status" }))).verdict).toBe("allow");
    expect((await m.decide(req({ command: "rm -rf /" }))).verdict).toBe("deny");
    expect((await m.decide(req({ command: "npm install" }))).verdict).toBe("deny"); // headless, no ask
  });

  it("always-allow persists to the project approvals file", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "h-appr-"));
    let called = 0;
    const m = new ApprovalManager(
      { mode: "default", allow: [], deny: [], ask: async () => (called++, "always-allow") },
      { projectDir: dir },
    );
    expect((await m.decide({ tool: "write", title: "w" })).verdict).toBe("allow");
    expect(called).toBe(1);
    // same call again: no ask
    expect((await m.decide({ tool: "write", title: "w" })).verdict).toBe("allow");
    expect(called).toBe(1);
    // file written for next session
    const file = join(dir, ".h", "approvals.json");
    expect(JSON.parse(await Bun.file(file).text()).allow).toContain("write");
  });
});
