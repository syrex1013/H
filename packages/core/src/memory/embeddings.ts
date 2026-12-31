/** Deterministic fallback when no embedding provider is reachable. Returns null instead of guessing. */
export interface EmbeddingProvider {
  readonly name: "ollama" | "none";
  embed(texts: string[]): Promise<number[][] | null>;
}

export function ollamaEmbeddings(baseUrl: string, model: string): EmbeddingProvider {
  const url = baseUrl.replace(/\/$/, "");
  return {
    name: "ollama",
    async embed(texts) {
      try {
        const res = await fetch(`${url}/api/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: texts }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as { embeddings?: number[][] };
        if (!json.embeddings || json.embeddings.length !== texts.length) return null;
        return json.embeddings;
      } catch {
        return null;
      }
    },
  };
}

export const noEmbeddings: EmbeddingProvider = { name: "none", embed: async () => null };
