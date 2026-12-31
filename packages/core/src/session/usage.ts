import type { Config } from "../config/schema.ts";
import { findPricing, type ModelPricing } from "../providers/pricing.ts";
import type { SessionEvent } from "./events.ts";

export class BudgetExceededError extends Error {
  constructor(public readonly usdCents: number) {
    super(`session budget exceeded: ${usdCents} cents`);
    this.name = "BudgetExceededError";
  }
}

export function sessionUsage(events: SessionEvent[]) {
  let inputTokens = 0, outputTokens = 0, costUsd = 0, unpriced = false;
  for (const [index, event] of events.entries()) {
    if (event.type !== "usage") continue;
    // Older versions wrote an unmarked cumulative total directly after the last step.
    if (event.meta?.scope === "turn" || (!event.meta?.scope && events[index - 1]?.type === "usage")) continue;
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    costUsd += event.costUsd;
    unpriced ||= Boolean(event.meta?.unpriced ?? (!event.costUsd && !findPricing(event.model)));
  }
  return { inputTokens, outputTokens, costUsd, unpriced };
}

export function turnBudget(config: Config, model: string, events: SessionEvent[]) {
  const slash = model.indexOf("/");
  const id = model.slice(slash + 1);
  const price = config.providers[model.slice(0, slash)]?.pricing?.[id];
  const pricing: ModelPricing | undefined = price
    ? { inputUsdPerMTok: price.input, outputUsdPerMTok: price.output, currency: "USD" }
    : findPricing(id);
  const limit = config.budgets.sessionUsdCents;
  const spent = limit > 0 ? sessionUsage(events).costUsd * 100 : 0;
  if (limit > 0) {
    if (spent >= limit) throw new BudgetExceededError(spent);
    if (!pricing) throw new Error(`No pricing for ${model}. Configure provider pricing to enforce the session budget.`);
  }
  return { limit, spent, pricing };
}
