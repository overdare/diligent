// @summary Search project memory files by id and/or content for LM-friendly lookup before update/delete

import type { Tool, ToolContext, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import { memoryExcerpt, searchMemory, tokenize } from "../memory/repository";
import { readMemoryCandidates } from "../memory/store";
import { clipInlineText, createSearchMemoryRenderPayload } from "./render-payload";

const CONTENT_PREVIEW_LENGTH = 300;
const EXACT_BODY_LIMIT = 4096;
const MAX_PREVIEWS = 20;

const searchMemorySchema = z
  .object({
    id: z.string().optional().describe("Optional exact memory id (the memory file name without '.md')."),
    id_prefix: z
      .string()
      .optional()
      .describe("Optional memory id prefix for finding a group of related ids, such as 'combat-'."),
    query: z
      .string()
      .optional()
      .describe(
        "Optional keywords matched against memory IDs, titles, descriptions and content. Exact IDs and titles rank first.",
      ),
  })
  .superRefine((value, ctx) => {
    const hasId = typeof value.id === "string" && value.id.trim().length > 0;
    const hasIdPrefix = typeof value.id_prefix === "string" && value.id_prefix.trim().length > 0;
    const hasQuery = typeof value.query === "string" && value.query.trim().length > 0;
    if (!hasId && !hasIdPrefix && !hasQuery) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["id"],
        message: "Provide at least one of id, id_prefix, or query",
      });
    }
  });

export function createSearchMemoryTool(memoryPath: string): Tool<typeof searchMemorySchema> {
  return {
    name: "search_memory",
    description:
      "Search this project's memory files by exact id, id prefix, and/or keyword query, to recall project context or to find the memory to revise before updating or deleting it. " +
      "Use short keyword queries like 'combat damage' or 'publish' when you do not know the id. " +
      `Results show up to ${MAX_PREVIEWS} previews. Use id alone to read the original Markdown before updating a note. If truncated, read the memory file.`,
    parameters: searchMemorySchema,
    execute: async (args, _ctx: ToolContext): Promise<ToolResult> => {
      const id = args.id?.trim();
      const candidates = await readMemoryCandidates(memoryPath, id, args.id_prefix?.trim());
      const matches = searchMemory(candidates, { query: args.query });
      const shown = matches.length > MAX_PREVIEWS ? matches.slice(0, MAX_PREVIEWS) : matches;

      let output: string;
      if (matches.length === 0) {
        output = "No memory entries found";
      } else {
        const tokens = new Set(tokenize(args.query));
        output = shown
          .map((entry) => {
            let preview: string;
            if (id && !tokens.size) {
              preview = entry.content;
              if (preview.length > EXACT_BODY_LIMIT) {
                preview = `${preview.slice(0, EXACT_BODY_LIMIT)}\n[Truncated: read ${id}.md for the full note.]`;
              }
            } else {
              preview = memoryExcerpt(entry.content, tokens, CONTENT_PREVIEW_LENGTH);
            }
            const description = clipInlineText(entry.description.replace(/\s+/g, " ").trim(), 150);
            const title = entry.name === entry.id ? "" : `${clipInlineText(entry.name, 100)} — `;
            return `${entry.id}\t[${entry.type}] ${title}${description}\n  ${preview}`;
          })
          .join("\n");
        if (shown.length < matches.length) {
          output = `Showing ${shown.length} of ${matches.length} matches. Narrow with id, id_prefix or query.\n${output}`;
        }
      }

      return {
        output,
        render: createSearchMemoryRenderPayload(args, shown, output, false),
        metadata: { matchCount: matches.length, displayedCount: shown.length, ids: shown.map((entry) => entry.id) },
      };
    },
  };
}
