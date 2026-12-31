import type { Config } from "../config/schema.ts";
import type { Logger } from "../logging.ts";

export type HookEvent =
  | "session:start"
  | "session:end"
  | "turn:start"
  | "turn:end"
  | "tool:before"
  | "tool:after"
  | "compact:before"
  | "compact:after";

export type HookFn = (payload: Record<string, unknown>) => Promise<void> | void;

/** Config shell hooks + in-process plugin hooks. Non-zero shell exit is logged, never thrown. */
export class HookRegistry {
  private fns = new Map<string, HookFn[]>();

  constructor(
    private config: Config,
    private cwd: string,
    private log?: Logger,
  ) {}

  on(event: HookEvent | string, fn: HookFn): void {
    const list = this.fns.get(event) ?? [];
    list.push(fn);
    this.fns.set(event, list);
  }

  async emit(event: HookEvent | string, payload: Record<string, unknown> = {}): Promise<void> {
    for (const fn of this.fns.get(event) ?? []) {
      try {
        await fn(payload);
      } catch (err) {
        this.log?.warn(`hook ${event} failed`, { error: String(err) });
      }
    }
    const configured = this.config.hooks?.[event];
    const cmds = !configured ? [] : Array.isArray(configured) ? configured : [configured];
    for (const cmd of cmds) {
      try {
        const proc = Bun.spawn(["bash", "-c", cmd], {
          cwd: this.cwd,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        proc.stdin.write(JSON.stringify({ event, ...payload }));
        proc.stdin.end();
        const code = await proc.exited;
        if (code !== 0) this.log?.warn(`config hook ${event} exited ${code}`, { cmd });
      } catch (err) {
        this.log?.warn(`config hook ${event} failed`, { error: String(err) });
      }
    }
  }
}
