import { z } from "zod";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";
import { isLocalUrl } from "../../privacy/index.ts";

const MAX = 20_000;

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function blocked(ctx: { config: { privacy: { airplane: boolean } } }, url: string): string | undefined {
  if (ctx.config.privacy.airplane && !isLocalUrl(url)) return `airplane mode: blocked ${url}`;
  return undefined;
}

export const webFetchTool: HTool = {
  name: "webfetch",
  description: "Fetch a URL and return text (HTML stripped). Optional prompt is echoed as the extraction goal.",
  category: "meta",
  inputSchema: z.object({
    url: z.string().url(),
    prompt: z.string().optional(),
  }),
  run: async (raw, ctx) => {
    const { url, prompt } = raw as { url: string; prompt?: string };
    const deny = blocked(ctx, url);
    if (deny) return toolError(deny);
    try {
      const res = await fetch(url, { headers: { "User-Agent": "h-harness/0.1" }, redirect: "follow", signal: ctx.signal });
      const rawText = await res.text();
      const text = (res.headers.get("content-type") ?? "").includes("html") ? stripHtml(rawText) : rawText;
      const body = text.length > MAX ? `${text.slice(0, MAX)}\n…[truncated]` : text;
      return toolText(`HTTP ${res.status} ${url}${prompt ? `\ngoal: ${prompt}` : ""}\n\n${body}`);
    } catch (err) {
      return toolError(`webfetch failed: ${(err as Error).message}`);
    }
  },
};

export const webSearchTool: HTool = {
  name: "websearch",
  description: "Search the web and return result titles and URLs.",
  category: "meta",
  inputSchema: z.object({
    query: z.string().min(1),
  }),
  run: async (raw, ctx) => {
    const { query } = raw as { query: string };
    if (ctx.config.privacy.airplane) return toolError("airplane mode: web search blocked");
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    try {
      const res = await fetch(url, { headers: { "User-Agent": "h-harness/0.1" }, signal: ctx.signal });
      const html = await res.text();
      const hits: string[] = [];
      const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) && hits.length < 8) {
        let href = m[1] ?? "";
        const uddg = href.match(/uddg=([^&]+)/);
        if (uddg?.[1]) href = decodeURIComponent(uddg[1]);
        hits.push(`${stripHtml(m[2] ?? "")}\n${href}`);
      }
      if (hits.length === 0) {
        const loose = [...html.matchAll(/uddg=([^&"]+)/g)].slice(0, 8).map((x) => decodeURIComponent(x[1] ?? ""));
        return toolText(loose.length ? loose.join("\n") : stripHtml(html).slice(0, 2000) || "(no results)");
      }
      return toolText(hits.join("\n\n"));
    } catch (err) {
      return toolError(`websearch failed: ${(err as Error).message}`);
    }
  },
};
