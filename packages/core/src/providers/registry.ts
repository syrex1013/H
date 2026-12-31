import type { LanguageModel } from "ai";
import type { Config } from "../config/schema.ts";

export interface ModelSpec {
  /** `provider/model-id` */
  ref: string;
  provider: string;
  modelId: string;
}

/** Resolve `provider/model` or (if unambiguous) a bare model id. */
export function parseModelRef(config: Config, ref: string): ModelSpec {
  const providerNames = Object.keys(config.providers);
  const slash = ref.indexOf("/");
  if (slash > 0) {
    const provider = ref.slice(0, slash);
    const modelId = ref.slice(slash + 1);
    if (!(provider in config.providers)) {
      throw new Error(`unknown provider "${provider}" in model ref "${ref}" (configured: ${providerNames.join(", ") || "none"})`);
    }
    return { ref, provider, modelId };
  }
  if (providerNames.length === 1) {
    return { ref: `${providerNames[0]}/${ref}`, provider: providerNames[0], modelId: ref };
  }
  throw new Error(`model ref "${ref}" must be written as provider/model (providers: ${providerNames.join(", ")})`);
}

export interface LoadedModel {
  spec: ModelSpec;
  model: LanguageModel;
  /** True when the model has no per-token price configured (cost tracking will be 0). */
  unpriced: boolean;
}

/**
 * Construct the concrete AI SDK model for a ref. Providers are built from
 * config (api key via env var name, never stored).
 */
export async function loadModel(config: Config, ref: string): Promise<LoadedModel> {
  const spec = parseModelRef(config, ref);
  const providerCfg = config.providers[spec.provider];
  if (!providerCfg) throw new Error(`no provider config for ${spec.provider}`);
  const { assertAirplaneAllowed } = await import("../privacy/index.ts");
  assertAirplaneAllowed(config.privacy.airplane, providerCfg.baseURL, providerCfg.kind);
  const apiKey = (providerCfg.apiKeyEnv ? process.env[providerCfg.apiKeyEnv] : undefined) ?? providerCfg.apiKey;

  if (providerCfg.kind === "openai-compatible") {
    const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
    const groq = (providerCfg.baseURL ?? "").includes("api.groq.com");
    const provider = createOpenAICompatible({
      name: providerCfg.name ?? spec.provider,
      baseURL: providerCfg.baseURL ?? "",
      apiKey: apiKey ?? "missing-api-key",
      headers: { "User-Agent": "h-harness/0.1", ...providerCfg.baseHeaders },
      includeUsage: true,
      // Groq rejects reasoning_content on assistant turns during tool loops.
      transformRequestBody: groq
        ? (body) => {
            const messages = Array.isArray(body.messages) ? body.messages : undefined;
            if (!messages) return body;
            return {
              ...body,
              messages: messages.map((m) => {
                if (!m || typeof m !== "object") return m;
                const { reasoning_content: _r, reasoning: _n, ...rest } = m as Record<string, unknown>;
                return rest;
              }),
            };
          }
        : undefined,
    });
    return { spec, model: provider(spec.modelId), unpriced: false };
  }
  if (providerCfg.kind === "anthropic") {
    const { createAnthropic } = await import("@ai-sdk/anthropic");
    const provider = createAnthropic({
      apiKey: apiKey ?? "missing-api-key",
      baseURL: providerCfg.baseURL,
      headers: providerCfg.baseHeaders,
    });
    return { spec, model: provider(spec.modelId), unpriced: false };
  }
  if (providerCfg.kind === "google") {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
    const provider = createGoogleGenerativeAI({
      apiKey: apiKey ?? "missing-api-key",
      baseURL: providerCfg.baseURL,
      headers: providerCfg.baseHeaders,
    });
    return { spec, model: provider(spec.modelId), unpriced: false };
  }
  throw new Error(`provider kind "${providerCfg.kind}" cannot be loaded here (fake models are created directly in tests)`);
}
