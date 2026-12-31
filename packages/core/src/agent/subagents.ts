import { HarnessContext } from "../harness/context.ts";
import { runAgentTurn } from "./index.ts";
import type { RunnerEvent } from "./runner.ts";
import type { Logger } from "../logging.ts";
import { createLogger } from "../logging.ts";

export interface SubagentSpec {
  prompt: string;
  modelRef?: string;
  maxSteps?: number;
  label?: string;
  signal?: AbortSignal;
  /** Observe child events (e.g. to relay progress to the parent UI). */
  onEvent?: (e: RunnerEvent) => void;
}

export interface SubagentResult {
  sessionId: string;
  text: string;
  label?: string;
}

/**
 * Runs child agent turns in their own sessions (own JSONL transcript, same
 * project store). Bounded by a semaphore; children never nest beyond
 * `maxDepth` (task tool children get a pool with depth+1).
 */
export class SubagentPool {
  private active = 0;
  private queue: Array<() => void> = [];
  private log: Logger;

  constructor(
    private opts: { maxConcurrent: number; maxDepth?: number; log?: Logger },
  ) {
    this.log = opts.log ?? createLogger("subagents");
  }

  get running(): number {
    return this.active;
  }

  get pending(): number {
    return this.queue.length;
  }

  private async acquire(): Promise<() => void> {
    if (this.active < this.opts.maxConcurrent) {
      this.active += 1;
      return () => this.releaseSlot();
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    return () => this.releaseSlot();
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  async run(ctx: HarnessContext, spec: SubagentSpec): Promise<SubagentResult> {
    const release = await this.acquire();
    try {
      const child = new HarnessContext({
        config: ctx.opts.config,
        cwd: ctx.opts.cwd,
        dataDir: ctx.opts.dataDir,
        interactive: false,
        logger: this.log,
      });
      await child.init();
      delete child.toolCtx.subagent;
      const result = await runAgentTurn(child, {
        prompt: spec.prompt,
        modelRef: spec.modelRef,
        maxSteps: spec.maxSteps ?? 24,
        signal: spec.signal,
        onEvent: spec.onEvent,
      });
      return { sessionId: result.sessionId, text: result.text, label: spec.label };
    } finally {
      release();
    }
  }
}
