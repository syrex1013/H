import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProviders, findProjectDir, loadConfig } from "../src/config/index.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "h-cfg-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("findProjectDir", () => {
  it("walks up from a subdirectory to the git root", async () => {
    await mkdir(join(dir, ".git"));
    const nested = join(dir, "packages", "cli");
    await mkdir(nested, { recursive: true });
    expect(findProjectDir(nested)).toBe(dir);
  });

  it("loads project config from a subdirectory", async () => {
    await mkdir(join(dir, ".h"), { recursive: true });
    await writeFile(join(dir, ".h", "config.json"), JSON.stringify({ approval: { mode: "yolo" } }));
    const nested = join(dir, "src");
    await mkdir(nested);
    expect(loadConfig(nested).approval.mode).toBe("yolo");
  });
});

describe("detectProviders", () => {
  it("picks groq from GROQ_API_KEY when no providers are configured", () => {
    const detected = detectProviders({ GROQ_API_KEY: "gsk_test" });
    expect(detected.providers.groq?.baseURL).toBe("https://api.groq.com/openai/v1");
    expect(detected.models.main).toBe("groq/openai/gpt-oss-120b");
  });
});
