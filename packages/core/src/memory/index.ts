import type { Config } from "../config/schema.ts";
import type { Database } from "bun:sqlite";
import { ObservationStore, type ObservationRow, type Recalled } from "./store.ts";
import { HeuristicExtractor, MemoryObserver, type Extractor } from "./extract.ts";
import { noEmbeddings, ollamaEmbeddings, type EmbeddingProvider } from "./embeddings.ts";

export { ObservationStore, type ObservationRow, type Recalled, type RememberInput, type ObservationKind } from "./store.ts";
export { HeuristicExtractor, LlmExtractor, MemoryObserver, type Extractor } from "./extract.ts";
export { noEmbeddings, ollamaEmbeddings, type EmbeddingProvider } from "./embeddings.ts";

export interface Memory {
  observer: MemoryObserver;
  recall(query: string, k?: number): Promise<Recalled[]>;
  list(limit?: number): ObservationRow[];
  consolidate(): string[];
}

/**
 * Observational memory facade (plan §5.3): observer runs post-turn; recall is
 * embedding-first when Ollama is reachable, lexical otherwise.
 */
export function openMemory(db: Database, config: Config, overrides: { extractor?: Extractor } = {}): Memory {
  const store = new ObservationStore(db);
  let embeddings: EmbeddingProvider = noEmbeddings;
  if (config.memory.provider !== "none") {
    embeddings = ollamaEmbeddings(config.memory.ollama?.url ?? "http://127.0.0.1:11434", config.memory.ollama?.model ?? "nomic-embed-text");
  }
  const observer = new MemoryObserver(store, overrides.extractor ?? new HeuristicExtractor(), embeddings);
  return {
    observer,
    recall: async (query, k = 8) => {
      if (embeddings.name === "ollama") {
        const vecs = await embeddings.embed([query]);
        if (vecs) {
          const vectorHits = store.recallVector(vecs[0], k);
          if (vectorHits.length > 0) return vectorHits;
        }
      }
      return store.recallKeyword(query, k);
    },
    list: (limit = 200) => store.list(limit),
    consolidate: () => store.consolidate(),
  };
}
