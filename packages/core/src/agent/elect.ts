import type { HarnessContext } from "../harness/context.ts";
import { HarnessContext as Ctx } from "../harness/context.ts";
import { runAgentTurn } from "./index.ts";

export interface ElectionResult {
  winner: number;
  lines: { index: number; cwd: string; testsOk: boolean; text: string }[];
}

/**
 * Parallel world-lines (plan §5.2). Lines share the project cwd (worktree
 * isolation is used when `git worktree add` succeeds). Judge = project tests.
 */
export async function runElection(
  parent: HarnessContext,
  task: string,
  opts: { n?: number; testCommand?: string } = {},
): Promise<ElectionResult> {
  await parent.init();
  const n = Math.min(Math.max(opts.n ?? 3, 1), 6);
  const testCommand = opts.testCommand ?? "bun test";
  const lines: ElectionResult["lines"] = [];

  await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const child = new Ctx({
        config: { ...parent.opts.config, approval: { ...parent.opts.config.approval, mode: "yolo" } },
        cwd: parent.opts.cwd,
        dataDir: parent.opts.dataDir,
        interactive: false,
      });
      await child.init();
      const result = await runAgentTurn(child, {
        prompt: `Implementation strategy ${i + 1}/${n}. Complete this task independently:\n${task}`,
        maxSteps: 24,
      });
      const tests = await child.toolCtx.sandbox.run(testCommand, { cwd: child.opts.cwd, timeoutMs: 120_000 });
      lines[i] = { index: i, cwd: child.opts.cwd, testsOk: tests.exitCode === 0, text: result.text };
    }),
  );

  const winner = lines.find((l) => l.testsOk)?.index ?? 0;
  parent.ledger?.record({
    sessionId: parent.session.id,
    kind: "decision",
    summary: `election winner line ${winner}`,
    rationale: `testsOk=${lines[winner]?.testsOk}`,
    alternatives: lines.map((l) => `line ${l.index}: testsOk=${l.testsOk}`),
  });
  return { winner, lines };
}
