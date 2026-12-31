export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface RunCommandOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: Record<string, string>;
  stdin?: string;
  maxBufferBytes?: number;
}

export interface Sandbox {
  /** Run a shell command (bash -c). */
  run(command: string, opts: RunCommandOptions): Promise<CommandResult>;
  readonly name: string;
}

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

type ReadOutcome = { bytes: Uint8Array; dropped: number };

async function readLimited(stream: ReadableStream<Uint8Array>, maxBuffer: number): Promise<ReadOutcome> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let dropped = 0;
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    if (total + chunk.length <= maxBuffer) {
      chunks.push(chunk);
      total += chunk.length;
    } else {
      chunks.push(chunk.slice(0, maxBuffer - total));
      total = maxBuffer;
      dropped += chunk.length;
      // Drain the rest without buffering it.
      const reader = stream.getReader();
      try {
        while (!(await reader.read()).done) {
          /* discard */
        }
      } catch {
        // stream already closed
      }
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return { bytes: out, dropped };
}

export class LocalSandbox implements Sandbox {
  readonly name = "local";

  async run(command: string, opts: RunCommandOptions): Promise<CommandResult> {
    opts.signal?.throwIfAborted();
    const maxBuffer = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    // Own a process group so cancelling a shell also stops its foreground pipeline.
    const detached = !!opts.signal && process.platform !== "win32";
    const proc = Bun.spawn(["bash", "-c", command], {
      cwd: opts.cwd,
      detached,
      env: opts.env ? ({ ...process.env, ...opts.env } as Record<string, string>) : process.env,
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (opts.stdin !== undefined && proc.stdin) {
      try {
        proc.stdin.write(opts.stdin);
        proc.stdin.end();
      } catch {
        // child exited before consuming stdin
      }
    }
    let timedOut = false;
    const stop = () => {
      try {
        if (detached) process.kill(-proc.pid, "SIGKILL");
        else proc.kill(9);
      } catch {
        // already exited
      }
    };
    opts.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    try {
      const [out, err] = await Promise.all([
        readLimited(proc.stdout as ReadableStream<Uint8Array>, maxBuffer),
        readLimited(proc.stderr as ReadableStream<Uint8Array>, maxBuffer),
      ]);
      const exitCode = await proc.exited;
      opts.signal?.throwIfAborted();
      const dec = new TextDecoder("utf8", { fatal: false });
      const stdout = dec.decode(out.bytes) + (out.dropped > 0 ? `\n[output truncated: ${out.dropped} bytes dropped]` : "");
      const stderr = dec.decode(err.bytes) + (err.dropped > 0 ? `\n[stderr truncated: ${err.dropped} bytes dropped]` : "");
      return { stdout, stderr, exitCode, timedOut };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
    }
  }
}
