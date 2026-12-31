import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deepMerge, readJsonFileSync } from "../util/json.ts";
import { defaultConfig } from "./defaults.ts";
import { configSchema, type Config } from "./schema.ts";

export * from "./schema.ts";
export { defaultConfig };

/**
 * Walk up from `start` to the nearest project root: a directory with
 * `.h/config.json`, `.git`, or a project `.h/` (not the global `~/.h`).
 * Falls back to `start` when none found.
 */
export function findProjectDir(start: string = process.cwd()): string {
  const origin = resolve(start);
  const home = resolve(homedir());
  let dir = origin;
  for (;;) {
    if (
      existsSync(join(dir, ".h", "config.json")) ||
      existsSync(join(dir, ".git")) ||
      (dir !== home && existsSync(join(dir, ".h")))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return origin;
    dir = parent;
  }
}

/** Layers: defaults <- ~/.h/config.json <- <project>/.h/config.json <- env(H_CONFIG_JSON). */
export function loadConfig(cwd: string = process.cwd()): Config {
  const projectDir = findProjectDir(cwd);
  const homeConfigPath = join(homedir(), ".h", "config.json");
  const projectConfigPath = join(projectDir, ".h", "config.json");
  let merged: unknown = { ...defaultConfig };
  merged = deepMerge(merged, readJsonFileSync(homeConfigPath));
  merged = deepMerge(merged, readJsonFileSync(projectConfigPath));
  if (process.env.H_CONFIG_JSON) {
    try {
      merged = deepMerge(merged, JSON.parse(process.env.H_CONFIG_JSON));
    } catch {
      // ignore malformed env override
    }
  }
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new Error(`invalid config: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return applyDetectedProviders(parsed.data);
}

/** Fill providers/models from well-known env keys when the user has not configured any. */
export function applyDetectedProviders(config: Config): Config {
  if (Object.keys(config.providers).length > 0) return config;
  const detected = detectProviders();
  if (Object.keys(detected.providers).length === 0) return config;
  return {
    ...config,
    providers: { ...detected.providers },
    models: { ...detected.models, ...config.models },
  };
}

export function detectProviders(env: NodeJS.ProcessEnv = process.env): Pick<Config, "providers" | "models"> {
  const providers: Config["providers"] = {};
  const models: Config["models"] = {};
  const add = (name: string, cfg: Config["providers"][string], main: string) => {
    providers[name] = cfg;
    if (!models.main) models.main = main;
  };
  if (env.ANTHROPIC_API_KEY) {
    add("anthropic", { kind: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" }, "anthropic/claude-sonnet-5-5");
  }
  if (env.OPENAI_API_KEY) {
    add("openai", { kind: "openai-compatible", baseURL: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" }, "openai/gpt-5");
  }
  if (env.GROQ_API_KEY) {
    add(
      "groq",
      { kind: "openai-compatible", baseURL: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY" },
      "groq/openai/gpt-oss-120b",
    );
  }
  if (env.GOOGLE_API_KEY || env.GEMINI_API_KEY) {
    add(
      "google",
      { kind: "google", apiKeyEnv: env.GOOGLE_API_KEY ? "GOOGLE_API_KEY" : "GEMINI_API_KEY" },
      "google/gemini-2.5-pro",
    );
  }
  if (env.OPENROUTER_API_KEY) {
    add(
      "openrouter",
      { kind: "openai-compatible", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
      "openrouter/anthropic/claude-sonnet-4",
    );
  }
  return { providers, models };
}

export function configPaths(cwd: string = process.cwd()): { home: string; project: string } {
  return { home: homeConfigPath(), project: join(findProjectDir(cwd), ".h", "config.json") };
}

function homeConfigPath(): string {
  return join(homedir(), ".h", "config.json");
}

export function configExists(cwd: string): boolean {
  return existsSync(join(findProjectDir(cwd), ".h", "config.json"));
}
