export interface ModelPricing {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  currency: "USD";
}

/** Approximate, hand-maintained pricing (USD per 1M tokens). Prefix-matched by model id. */
const PRICES: { match: string; price: ModelPricing }[] = [
  { match: "claude-opus-4", price: { inputUsdPerMTok: 15, outputUsdPerMTok: 75, currency: "USD" } },
  { match: "claude-sonnet-4", price: { inputUsdPerMTok: 3, outputUsdPerMTok: 15, currency: "USD" } },
  { match: "claude-haiku-4", price: { inputUsdPerMTok: 1, outputUsdPerMTok: 5, currency: "USD" } },
  { match: "gpt-5", price: { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10, currency: "USD" } },
  { match: "gpt-4.1", price: { inputUsdPerMTok: 2, outputUsdPerMTok: 8, currency: "USD" } },
  { match: "o4-mini", price: { inputUsdPerMTok: 1.1, outputUsdPerMTok: 4.4, currency: "USD" } },
  { match: "o3", price: { inputUsdPerMTok: 2, outputUsdPerMTok: 8, currency: "USD" } },
  { match: "gemini-2.5-pro", price: { inputUsdPerMTok: 1.25, outputUsdPerMTok: 10, currency: "USD" } },
  { match: "gemini-2.5-flash", price: { inputUsdPerMTok: 0.3, outputUsdPerMTok: 2.5, currency: "USD" } },
  { match: "gemma", price: { inputUsdPerMTok: 0.075, outputUsdPerMTok: 0.15, currency: "USD" } },
  { match: "deepseek-chat", price: { inputUsdPerMTok: 0.27, outputUsdPerMTok: 1.1, currency: "USD" } },
  { match: "deepseek-reasoner", price: { inputUsdPerMTok: 0.55, outputUsdPerMTok: 2.19, currency: "USD" } },
  { match: "grok-3", price: { inputUsdPerMTok: 3, outputUsdPerMTok: 15, currency: "USD" } },
];

export function findPricing(modelId: string): ModelPricing | undefined {
  const lower = modelId.toLowerCase();
  for (const { match, price } of PRICES) {
    if (lower.includes(match)) return price;
  }
  return undefined;
}

export interface UsageLike {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export function costOf(usage: UsageLike, pricing: ModelPricing | undefined): number {
  if (!pricing) return 0;
  const input = usage.inputTokens + (usage.cacheWriteTokens ?? 0);
  return (input / 1e6) * pricing.inputUsdPerMTok + (usage.outputTokens / 1e6) * pricing.outputUsdPerMTok;
}
