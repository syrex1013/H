import type { Config } from "../config/schema.ts";
import { loadModel, type LoadedModel } from "./registry.ts";

export type ModelTier = "main" | "fast" | "embed" | "verifier";

/** Primary ref for a tier plus configured fallbacks, de-duplicated. */
export function modelChain(config: Config, tierOrRef: string): string[] {
  const primary = (config.models as Record<string, string | undefined>)[tierOrRef] ?? tierOrRef;
  const extra = config.routing?.fallbacks?.[tierOrRef] ?? config.routing?.fallbacks?.[primary] ?? [];
  const out: string[] = [];
  for (const ref of [primary, ...extra]) {
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/** Load the first model in the chain that constructs successfully. */
export async function loadModelWithFallback(config: Config, tierOrRef: string): Promise<LoadedModel> {
  const chain = modelChain(config, tierOrRef);
  if (chain.length === 0) throw new Error(`no model configured for ${tierOrRef}`);
  let last: Error | undefined;
  for (const ref of chain) {
    try {
      return await loadModel(config, ref);
    } catch (err) {
      last = err as Error;
    }
  }
  throw last ?? new Error(`failed to load model ${tierOrRef}`);
}

export function modelFamily(ref: string): string {
  const id = ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
  const lower = id.toLowerCase();
  if (lower.includes("claude")) return "anthropic";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4")) return "openai";
  if (lower.includes("gemini") || lower.includes("gemma")) return "google";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("grok")) return "xai";
  return lower.split(/[-_]/)[0] ?? lower;
}
