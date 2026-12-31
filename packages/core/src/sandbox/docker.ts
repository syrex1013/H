import type { CommandResult, RunCommandOptions, Sandbox } from "./local.ts";
import { LocalSandbox } from "./local.ts";

/** Docker exec adapter: bind-mounts cwd, optional network isolation. Falls back to local if docker is missing. */
export class DockerSandbox implements Sandbox {
  readonly name = "docker";
  private fallback = new LocalSandbox();

  constructor(
    private opts: { image: string; network: "none" | "bridge" },
  ) {}

  async run(command: string, run: RunCommandOptions): Promise<CommandResult> {
    run.signal?.throwIfAborted();
    if (!Bun.which("docker")) return this.fallback.run(command, run);
    const timeoutMs = run.timeoutMs ?? 120_000;
    const args = [
      "docker",
      "run",
      "--rm",
      "--network",
      this.opts.network,
      "-v",
      `${run.cwd}:/work`,
      "-w",
      "/work",
      this.opts.image,
      "bash",
      "-c",
      command,
    ];
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: run.stdin !== undefined ? "pipe" : "ignore", signal: run.signal });
    if (run.stdin !== undefined && proc.stdin) {
      proc.stdin.write(run.stdin);
      proc.stdin.end();
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill(9);
    }, timeoutMs);
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(timer);
    return { stdout, stderr, exitCode, timedOut };
  }
}
