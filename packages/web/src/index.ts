import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { HarnessContext, findProjectDir, loadConfig, runAgentTurn, VERSION } from "@h/core";
import { randomBytes } from "node:crypto";

export interface ServeWebOptions {
  cwd: string;
  dataDir: string;
  port?: number;
  token?: string;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>H</title>
<style>
body{font:14px/1.4 ui-sans-serif,system-ui;margin:0;background:#111;color:#ddd}
header{padding:12px 16px;border-bottom:1px solid #333}
main{display:grid;grid-template-columns:240px 1fr;height:calc(100vh - 49px)}
#sessions{border-right:1px solid #333;overflow:auto;padding:8px}
#chat{display:flex;flex-direction:column}
#log{flex:1;overflow:auto;padding:12px;white-space:pre-wrap}
form{display:flex;gap:8px;padding:8px;border-top:1px solid #333}
input,button{font:inherit;background:#1b1b1b;color:#ddd;border:1px solid #444;padding:8px}
input{flex:1}
.s{padding:6px;cursor:pointer}.s:hover{background:#222}
</style></head>
<body>
<header>H web · <span id="meta"></span></header>
<main>
<aside id="sessions"></aside>
<section id="chat"><div id="log"></div>
<form id="f"><input id="p" placeholder="Message" autocomplete="off"><button>Send</button></form>
</section></main>
<script>
const token = new URLSearchParams(location.search).get("token") || localStorage.token || "";
if (token) localStorage.token = token;
const hdr = { authorization: "Bearer " + token, "content-type": "application/json" };
const log = document.getElementById("log");
async function refresh(){
  const r = await fetch("/api/sessions", { headers: hdr });
  const rows = await r.json();
  document.getElementById("sessions").innerHTML = rows.map(s => '<div class="s" data-id="'+s.id+'">'+(s.title||s.id)+'</div>').join("");
}
document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = document.getElementById("p").value;
  document.getElementById("p").value = "";
  log.textContent += "\\n› " + prompt + "\\n";
  const r = await fetch("/api/chat", { method:"POST", headers: hdr, body: JSON.stringify({ prompt }) });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    log.textContent += dec.decode(value);
  }
};
refresh();
</script></body></html>`;

export function createWebApp(opts: ServeWebOptions & { token: string }): Hono {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const q = c.req.query("token");
    if (auth !== `Bearer ${opts.token}` && q !== opts.token) return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  app.get("/", (c) => c.html(PAGE));
  app.get("/api/health", (c) => c.json({ ok: true, version: VERSION }));
  app.get("/api/sessions", async (c) => {
    const ctx = new HarnessContext({ config: loadConfig(opts.cwd), cwd: opts.cwd, dataDir: opts.dataDir, interactive: false });
    await ctx.init();
    const projectId = ctx.session.store.upsertProject(findProjectDir(opts.cwd));
    return c.json(ctx.session.store.listSessions(projectId, 50));
  });
  app.get("/api/ledger", async (c) => {
    const ctx = new HarnessContext({ config: loadConfig(opts.cwd), cwd: opts.cwd, dataDir: opts.dataDir, interactive: false });
    await ctx.init();
    return c.json(ctx.ledger.list(undefined, 50));
  });
  app.post("/api/chat", async (c) => {
    const body = (await c.req.json()) as { prompt?: string; sessionId?: string };
    if (!body.prompt) return c.json({ error: "prompt required" }, 400);
    return streamSSE(c, async (stream) => {
      const ctx = new HarnessContext({
        config: loadConfig(opts.cwd),
        cwd: opts.cwd,
        dataDir: opts.dataDir,
        sessionId: body.sessionId,
        continueLast: !body.sessionId,
        interactive: false,
      });
      try {
        await runAgentTurn(ctx, {
          prompt: body.prompt,
          onEvent: (e) => {
            void stream.writeSSE({ data: JSON.stringify(e) });
          },
        });
      } catch (err) {
        await stream.writeSSE({ data: JSON.stringify({ kind: "error", message: (err as Error).message }) });
      }
    });
  });
  return app;
}

export async function serveWeb(opts: ServeWebOptions): Promise<void> {
  const token = opts.token ?? process.env.H_WEB_TOKEN ?? randomBytes(16).toString("hex");
  const port = opts.port ?? Number(process.env.H_WEB_PORT ?? 8787);
  const app = createWebApp({ ...opts, token });
  process.stderr.write(`H web http://127.0.0.1:${port}/?token=${token}\n`);
  Bun.serve({ port, hostname: "127.0.0.1", fetch: app.fetch });
  await new Promise(() => undefined);
}
