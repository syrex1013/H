import { describe, expect, it } from "bun:test";
import { createWebApp } from "../src/index.ts";

describe("web api", () => {
  it("rejects missing token and serves health with token", async () => {
    const app = createWebApp({ cwd: process.cwd(), dataDir: "/tmp/h-web-test", token: "secret" });
    const denied = await app.request("/api/health");
    expect(denied.status).toBe(401);
    const ok = await app.request("/api/health", { headers: { authorization: "Bearer secret" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, version: "0.1.0" });
  });
});
