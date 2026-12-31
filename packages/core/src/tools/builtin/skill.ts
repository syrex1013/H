import { z } from "zod";
import { readFile } from "node:fs/promises";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";
import { loadSkills } from "../../skills/load.ts";
import { findProjectDir } from "../../config/index.ts";

export const skillTool: HTool = {
  name: "skill",
  description: "Load a SKILL.md by name and return its instructions. Use when a listed skill matches the task.",
  category: "read",
  inputSchema: z.object({
    name: z.string().min(1).optional(),
    skill: z.string().min(1).optional().describe("Claude Code alias for name"),
  }),
  run: async (raw, ctx) => {
    const input = raw as { name?: string; skill?: string };
    const name = (input.name ?? input.skill ?? "").replace(/^\//, "");
    if (!name) return toolError("skill requires name");
    const skills = loadSkills(findProjectDir(ctx.cwd), ctx.config.skills.paths);
    const hit = skills.find((s) => s.name === name);
    if (!hit) return toolError(`unknown skill: ${name}. Available: ${skills.slice(0, 30).map((s) => s.name).join(", ")}`);
    try {
      const body = await readFile(hit.path, "utf8");
      return toolText(body, { path: hit.path });
    } catch (err) {
      return toolError(`skill read failed: ${(err as Error).message}`);
    }
  },
};
