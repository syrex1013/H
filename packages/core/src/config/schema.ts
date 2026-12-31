import { z } from "zod";

export const providerKindSchema = z.enum(["openai-compatible", "anthropic", "google", "fake"]);

export const providerConfigSchema = z.looseObject({
  kind: providerKindSchema,
  name: z.string().optional(),
  baseURL: z.string().optional(),
  /** Name of env var holding the API key; never the key itself. */
  apiKeyEnv: z.string().default("").optional(),
  apiKey: z.string().optional(),
  baseHeaders: z.record(z.string(), z.string()).optional(),
  /** Known model ids; empty means "ask the provider at runtime" (future). */
  models: z.array(z.string()).optional(),
  /** Pricing in $ per MTok for cost accounting. */
  pricing: z.record(z.string(), z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() })).optional(),
});

export const modelTiersSchema = z.looseObject({
  main: z.string().optional(),
  fast: z.string().optional(),
  embed: z.string().optional(),
  verifier: z.string().optional(),
});

export const approvalConfigSchema = z.looseObject({
  /** plan = read-only; default = ask; acceptEdits = auto-allow file edits; yolo = allow all. */
  mode: z.enum(["plan", "default", "acceptEdits", "yolo"]).default("default"),
  /** Tool names or "tool:glob" command prefixes auto-approved. */
  allow: z.array(z.string()).default([]),
  /** Tool names or command prefixes always denied. */
  deny: z.array(z.string()).default([]),
});

export const sandboxConfigSchema = z.looseObject({
  mode: z.enum(["native", "off", "docker"]).default("native"),
  bashTimeoutMs: z.number().int().min(1000).max(3_600_000).default(600_000),
  image: z.string().default("debian:bookworm-slim"),
  network: z.enum(["none", "bridge"]).default("none"),
});

export const mcpServerConfigSchema = z.looseObject({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
});

export const routingConfigSchema = z.looseObject({
  /** Additional model refs tried in order when the tier's model fails. */
  fallbacks: z.record(z.string(), z.array(z.string())).default({}),
});

export const memoryConfigSchema = z.looseObject({
  provider: z.enum(["auto", "none"]).default("auto"),
  maxObservations: z.number().int().min(10).default(200),
  /** Local embeddings endpoint (Ollama) used when provider != none. */
  ollama: z
    .looseObject({
      url: z.string().default("http://127.0.0.1:11434"),
      model: z.string().default("nomic-embed-text"),
    })
    .default({ url: "http://127.0.0.1:11434", model: "nomic-embed-text" }),
});

export const contextosConfigSchema = z.looseObject({
  windowTokens: z.number().int().positive().optional(),
  /** Reserved tokens kept as headroom when composing the live window. */
  headroomTokens: z.number().int().default(16_000),
  /** Hard cap for a single tool result before paging. */
  toolResultSoftCapTokens: z.number().int().default(8_000),
});

export const budgetsConfigSchema = z.looseObject({
  /** Soft session budget in USD cents; 0 disables. */
  sessionUsdCents: z.number().int().nonnegative().default(0),
  stepWarnCents: z.number().default(0),
});

export const privacyConfigSchema = z.looseObject({
  /** Regexes (JS syntax) whose matches are redacted from transcripts/logs. */
  redactPatterns: z.array(z.string()).default([]),
  /** Airplane mode: block all network egress except configured local endpoints. */
  airplane: z.boolean().default(false),
});

export const configSchema = z.looseObject({
  $schema: z.string().optional(),
  providers: z.record(z.string(), providerConfigSchema).default({}),
  models: modelTiersSchema.default({}),
  routing: routingConfigSchema.optional(),
  approval: approvalConfigSchema.default({ mode: "default", allow: [], deny: [] }),
  sandbox: sandboxConfigSchema.default({ mode: "native", bashTimeoutMs: 600_000, image: "debian:bookworm-slim", network: "none" }),
  mcpServers: z.record(z.string(), mcpServerConfigSchema).default({}),
  hooks: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
  plugins: z.array(z.string()).default([]),
  skills: z.looseObject({ paths: z.array(z.string()).default([]) }).default({ paths: [] }),
  governor: z
    .looseObject({
      maxRepeats: z.number().int().default(2),
      maxRepeatsToStop: z.number().int().default(3),
      maxConsecutive: z.number().int().default(6),
    })
    .default({ maxRepeats: 2, maxRepeatsToStop: 3, maxConsecutive: 6 }),
  memory: memoryConfigSchema.default({ provider: "auto", maxObservations: 200, ollama: { url: "http://127.0.0.1:11434", model: "nomic-embed-text" } }),
  contextos: contextosConfigSchema.default({ headroomTokens: 16_000, toolResultSoftCapTokens: 8_000 }),
  budgets: budgetsConfigSchema.default({ sessionUsdCents: 0, stepWarnCents: 0 }),
  goals: z.object({ maxAttempts: z.number().int().positive().optional(), testCommand: z.string().trim().min(1).optional() }).optional(),
  privacy: privacyConfigSchema.default({ redactPatterns: [], airplane: false }),
  ui: z.looseObject({ theme: z.string().optional() }).default({}),
  experimental: z.record(z.string(), z.unknown()).default({}),
});

export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type ModelTiers = z.infer<typeof modelTiersSchema>;
export type ApprovalConfig = z.infer<typeof approvalConfigSchema>;
export type SandboxConfig = z.infer<typeof sandboxConfigSchema>;
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type Config = z.infer<typeof configSchema>;
