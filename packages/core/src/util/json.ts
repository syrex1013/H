import { existsSync, readFileSync } from "node:fs";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a JSON file, returning undefined when missing or invalid. */
export function readJsonFileSync(path: string): unknown | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Deep-merge `b` over `a`. Plain objects merge recursively; everything else
 * (including arrays) is replaced by `b`'s value. Mutates neither input.
 */
export function deepMerge<T>(a: T, b: unknown): T {
  if (isRecord(a) && isRecord(b)) {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) {
      out[k] = deepMerge((out as Record<string, unknown>)[k], v);
    }
    return out as T;
  }
  return (b === undefined ? a : (b as T)) as T;
}
