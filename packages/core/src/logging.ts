export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let globalLevel: number | undefined;

function currentLevel(): number {
  if (globalLevel === undefined) {
    const env = (process.env.H_LOG ?? "").toLowerCase();
    globalLevel = LEVELS[(env as LogLevel) in LEVELS ? (env as LogLevel) : "info"];
  }
  return globalLevel;
}

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

/** Minimal structured stderr logger. No dependencies. */
export function createLogger(name: string, level?: LogLevel): Logger {
  const min = level ? LEVELS[level] : currentLevel();
  const emit = (lvl: LogLevel, msg: string, meta?: unknown) => {
    if (LEVELS[lvl] < min) return;
    const line = `${new Date().toISOString()} ${lvl.toUpperCase()} [${name}] ${msg}`;
    if (meta === undefined) process.stderr.write(`${line}\n`);
    else process.stderr.write(`${line} ${JSON.stringify(meta)}\n`);
  };
  return {
    debug: (m, meta) => emit("debug", m, meta),
    info: (m, meta) => emit("info", m, meta),
    warn: (m, meta) => emit("warn", m, meta),
    error: (m, meta) => emit("error", m, meta),
  };
}
