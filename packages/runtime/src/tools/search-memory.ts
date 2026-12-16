// @summary Search project memory files by id and/or content for LM-friendly lookup before update/delete

import type { Tool, ToolContext, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import { reviewMemory, searchMemory } from "../memory/repository";
import { readMemoryCandidates } from "../memory/store";
import { clipInlineText, createSearchMemoryRenderPayload, createTextRenderPayload } from "./render-payload";

const CONTENT_PREVIEW_LENGTH = 300;
const MAX_PREVIEWS = 20;

const searchMemorySchema = z
  .object({
    id: z.string().optional().describe("Optional exact memory id (the memory file name without '.md')."),
    review: z
      .boolean()
      .optional()
      .describe("Inspect index and file consistency without writing. Add id to get a revision for a reviewed change."),
    id_prefix: z
      .string()
      .optional()
      .describe("Optional memory id prefix for finding a group of related ids, such as 'combat-'."),
    query: z
      .string()
      .optional()
      .describe(
        "Optional short keyword query matched against memory names, descriptions, and content using case-insensitive token matching.",
      ),
  })
  .superRefine((value, ctx) => {
    const hasId = typeof value.id === "string" && value.id.trim().length > 0;
    const hasIdPrefix = typeof value.id_prefix === "string" && value.id_prefix.trim().length > 0;
    const hasQuery = typeof value.query === "string" && value.query.trim().length > 0;
    if (value.review) {
      if (hasIdPrefix || hasQuery)
        ctx.addIssue({ code: "custom", message: "Review accepts only an optional exact id" });
      return;
    }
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
      "Each match shows its id, type, description, and the start of its content; read the memory file for the full text. " +
      "Narrow broad results with id_prefix. For a requested memory audit use review=true, then review individual IDs before proposing changes.",
    parameters: searchMemorySchema,
    execute: async (args, _ctx: ToolContext): Promise<ToolResult> => {
      const id = args.id?.trim();
      if (args.review) {
        const { findings, revision } = await reviewMemory(memoryPath, id);
        let summary = "No structural memory issues found";
        if (findings.length) summary = `Memory review findings: ${findings.length}`;
        const output = [summary, ...findings, ...(revision ? [`Revision: ${revision}`] : [])].join("\n");
        return {
          output,
          render: createTextRenderPayload(id ? `review ${id}` : "review memory", output),
          metadata: { findingCount: findings.length, revision },
        };
      }
      const candidates = await readMemoryCandidates(memoryPath, id, args.id_prefix?.trim());
      const matches = searchMemory(candidates, { query: args.query });
      const shown = matches.length > MAX_PREVIEWS ? matches.slice(0, MAX_PREVIEWS) : matches;

      let output: string;
      if (matches.length === 0) {
        output = "No memory entries found";
      } else {
        output = shown
          .map((entry) => {
            const preview = clipInlineText(entry.content.replace(/\s+/g, " ").trim(), CONTENT_PREVIEW_LENGTH);
            const description = clipInlineText(entry.description.replace(/\s+/g, " ").trim(), 150);
            return `${entry.id}\t[${entry.type}] ${description}\n  ${preview}`;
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
