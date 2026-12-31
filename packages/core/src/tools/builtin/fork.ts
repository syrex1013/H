import { z } from "zod";
import type { HTool } from "../types.ts";
import { toolError, toolText } from "../types.ts";
import { forkSession } from "../../session/fork.ts";

const inputSchema = z.object({
  label: z.string().optional().describe("Branch label"),
  upToSeq: z.number().int().min(1).optional().describe("Copy events up to this sequence number"),
});

export const forkTool: HTool = {
  name: "fork",
  description: "Fork the current session into a named branch. The parent transcript is copied up to upToSeq (or fully).",
  category: "meta",
  inputSchema,
  run: async (raw, ctx) => {
    const { label, upToSeq } = raw as z.infer<typeof inputSchema>;
    try {
      const result = await forkSession(ctx.session.log, ctx.session.handle.store, {
        parentId: ctx.session.id,
        cwd: ctx.cwd,
        label,
        upToSeq,
      });
      return toolText(`forked ${result.parentId} -> ${result.id} (${result.copiedEvents} events)`, {
        id: result.id,
        parentId: result.parentId,
        copiedEvents: result.copiedEvents,
      });
    } catch (err) {
      return toolError(`fork failed: ${(err as Error).message}`);
    }
  },
};
