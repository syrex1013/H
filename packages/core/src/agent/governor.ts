/** Doom-loop governor (plan §5.5): detects repetition-of-failure and escalates. */
export type GovernorAction = "ok" | "warn" | "stop";

export interface GovernorVerdict {
  action: GovernorAction;
  message?: string;
}

interface CallRecord {
  toolName: string;
  signature: string;
  ok: boolean;
  ts: number;
}

export class Governor {
  private records: CallRecord[] = [];
  private signatures = new Map<string, { fails: number; total: number }>();

  constructor(
    private opts: {
      /** Same-signature consecutive failures before a warning. */
      maxRepeats?: number;
      /** Same-signature consecutive failures before abort. */
      maxRepeatsToStop?: number;
      /** Any-failure consecutive count before stopping. */
      maxConsecutive?: number;
      log?: { info: (m: string, meta?: unknown) => void; warn: (m: string, meta?: unknown) => void };
    } = {},
  ) {}

  record(toolName: string, input: unknown, ok: boolean, signature?: string): GovernorVerdict {
    const sig = signature ?? stableSignature(toolName, input);
    const rec: CallRecord = { toolName, signature: sig, ok, ts: 0 };
    this.records.push(rec);
    const entry = this.signatures.get(sig) ?? { fails: 0, total: 0 };
    if (ok) {
      this.signatures.set(sig, { fails: 0, total: entry.total + 1 });
      return { action: "ok" };
    }
    entry.fails += 1;
    entry.total += 1;
    this.signatures.set(sig, entry);
    const maxRepeats = this.opts.maxRepeats ?? 2;
    const maxStop = this.opts.maxRepeatsToStop ?? 3;
    const maxConsecutive = this.opts.maxConsecutive ?? 6;
    if (entry.fails >= maxStop) {
      this.opts.log?.warn?.("governor: stopping run — repeated identical failure", { signature: sig, fails: entry.fails });
      return {
        action: "stop",
        message: `doom loop: "${toolName}" failed ${entry.fails}x with the same arguments`,
      };
    }
    if (entry.fails >= maxRepeats) {
      this.opts.log?.warn?.("governor: repeated failure", { signature: sig, fails: entry.fails });
      return { action: "warn", message: `warning: "${toolName}" failed ${entry.fails}x with identical arguments; change approach` };
    }
    if (this.consecutiveFails() >= maxConsecutive) {
      return { action: "stop", message: `doom loop: ${maxConsecutive} consecutive tool failures` };
    }
    return { action: "ok" };
  }

  private consecutiveFails(): number {
    let n = 0;
    for (let i = this.records.length - 1; i >= 0; i--) {
      if (this.records[i].ok) break;
      n += 1;
    }
    return n;
  }
}

export class DoomLoopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DoomLoopError";
  }
}

/** Stable string signature of a tool call for repeat detection. */
export function stableSignature(toolName: string, input: unknown): string {
  return `${toolName}:${JSON.stringify(canonicalize(input))}`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}
