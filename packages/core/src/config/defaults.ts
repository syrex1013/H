import type { Config } from "./schema.ts";

export const defaultConfig: Readonly<Config> = Object.freeze({
  providers: {},
  models: {},
  routing: { fallbacks: {} },
  approval: { mode: "default", allow: [], deny: [] },
  sandbox: { mode: "native", bashTimeoutMs: 600_000, image: "debian:bookworm-slim", network: "none" },
  mcpServers: {},
  hooks: {},
  plugins: [],
  skills: { paths: [] },
  governor: { maxRepeats: 2, maxRepeatsToStop: 3, maxConsecutive: 6 },
  memory: { provider: "auto", maxObservations: 200, ollama: { url: "http://127.0.0.1:11434", model: "nomic-embed-text" } },
  contextos: { headroomTokens: 16_000, toolResultSoftCapTokens: 8_000 },
  budgets: { sessionUsdCents: 0, stepWarnCents: 0 },
  privacy: { redactPatterns: [], airplane: false },
  ui: {},
  experimental: {},
} as Config);
