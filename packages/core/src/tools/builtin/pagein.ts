import { z } from "zod";
import type { HTool } from "../types.ts";
import { readTool } from "./read.ts";

const inputSchema = z.object({
  path: z.string().min(1).describe("File to page back into context"),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
});

/** ContextOS demand-paging: re-read a file whose body was evicted from the live window. */
export const pageInTool: HTool = {
  name: "page_in",
  description: "Re-read a file that ContextOS paged out of the live window. Same semantics as read.",
  category: "read",
  inputSchema,
  run: (raw, ctx) => readTool.run(raw, ctx),
};
