/** Token estimation: chars/4 heuristic; replaced by real usage when available. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateMessageTokens(message: unknown): number {
  return estimateTokens(JSON.stringify(message ?? null));
}

export function estimateMessagesTokens(messages: unknown[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}
