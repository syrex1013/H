import { z } from "zod";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";

export const askUserTool: HTool = {
  name: "askuserquestion",
  description: "Ask the user a multiple-choice or free-text question and wait for the answer.",
  category: "read",
  inputSchema: z.object({
    question: z.string().min(1).optional(),
    questions: z
      .array(z.object({ question: z.string(), options: z.array(z.string()).optional() }))
      .optional(),
    options: z.array(z.string()).optional(),
  }),
  run: async (raw, ctx) => {
    const input = raw as {
      question?: string;
      questions?: { question: string; options?: string[] }[];
      options?: string[];
    };
    const question = input.question ?? input.questions?.[0]?.question;
    const options = input.options ?? input.questions?.[0]?.options;
    if (!question) return toolError("askuserquestion requires question");
    if (!ctx.askUser) return toolError(`not interactive; question was: ${question}`);
    const answer = await ctx.askUser({ question, options });
    return toolText(answer);
  },
};

export const enterPlanModeTool: HTool = {
  name: "enterplanmode",
  description: "Switch to plan mode: read-only tools only, design before coding.",
  category: "read",
  inputSchema: z.object({}),
  run: (_raw, ctx) => {
    ctx.setApprovalMode?.("plan");
    ctx.config.approval.mode = "plan";
    return toolText("plan mode on: only read-only tools are allowed");
  },
};

export const exitPlanModeTool: HTool = {
  name: "exitplanmode",
  description: "Leave plan mode and return to default approvals.",
  category: "read",
  inputSchema: z.object({
    plan: z.string().optional(),
  }),
  run: (raw, ctx) => {
    ctx.setApprovalMode?.("default");
    ctx.config.approval.mode = "default";
    const plan = (raw as { plan?: string }).plan;
    return toolText(plan ? `left plan mode\n${plan}` : "left plan mode");
  },
};
