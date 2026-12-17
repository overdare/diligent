// @summary Create, patch, replace or delete project memory files across sessions

import type { Tool, ToolContext, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import { deleteMemory, type MemoryUpsertStatus, patchMemory, upsertMemory } from "../memory/repository";
import { MemoryTypeSchema } from "../protocol/index";
import { createUpdateMemoryRenderPayload } from "./render-payload";

const UPSERT_OUTPUT_PREFIX: Record<MemoryUpsertStatus, string> = {
  created: "Memory saved",
  updated: "Memory updated",
  duplicate: "Memory already saved; refreshed existing entry",
};

const updateMemorySchema = z
  .object({
    action: z
      .enum(["upsert", "patch", "delete"])
      .default("upsert")
      .describe(
        "Use patch for one correction, upsert for a new or fully rewritten note, delete to forget a whole note.",
      ),
    old_text: z
      .string()
      .optional()
      .describe("Patch only: exact text occurring once in the current Markdown body, including whitespace."),
    id: z
      .string()
      .optional()
      .describe(
        "Memory file name without '.md'. Required for patch and delete. Use the existing id for a rewrite; omit to create a new note.",
      ),
    type: MemoryTypeSchema.optional().describe(
      "Required for upsert. 'project': decisions with their reasons, constraints, and remaining work. 'reference': where external or long-form material lives. 'feedback': how the user wants work done, including corrections. 'user': facts about the user.",
    ),
    name: z.string().optional().describe("Short title shown in the MEMORY.md index."),
    description: z
      .string()
      .optional()
      .describe("One-line summary for the MEMORY.md index that tells a future session when to read this memory."),
    content: z
      .string()
      .optional()
      .describe("For patch, only the literal replacement for old_text. For upsert, the complete Markdown body."),
  })
  .superRefine((value, ctx) => {
    if (value.action !== "upsert" && !value.id?.trim()) {
      ctx.addIssue({ code: "custom", path: ["id"], message: `id is required for ${value.action}` });
    }
    if (value.action === "patch") {
      if (!value.old_text?.trim())
        ctx.addIssue({ code: "custom", path: ["old_text"], message: "Provide the original text" });
      if (value.name !== undefined || value.type !== undefined) {
        ctx.addIssue({ code: "custom", message: "Patch preserves name and type. Omit both fields." });
      }
    } else if (value.old_text !== undefined) {
      ctx.addIssue({ code: "custom", path: ["old_text"], message: "old_text requires action='patch'" });
    }
    if (value.action === "delete") return;
    if (value.action === "upsert" && !value.type) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["type"],
        message: "type is required when action is upsert",
      });
    }
    if (!value.content || value.content.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["content"],
        message: `content is required for ${value.action}`,
      });
    }
  });

export function createUpdateMemoryTool(memoryPath: string, sessionId?: string): Tool<typeof updateMemorySchema> {
  return {
    name: "update_memory",
    description:
      "Create, update, or delete a project memory: one Markdown file in this project's memory directory plus its line in MEMORY.md, which later sessions in this project load at start. " +
      "Record what a later session would otherwise have to rediscover: decisions and why they were made, remaining work, where references live (link a path such as a docs/ file instead of copying it), and the user's durable preferences and corrections. " +
      "Compare existing notes before writing. For a correction use action='patch', id, old_text and replacement content. Include description if the index summary also needs revision. Preserve exceptions and skip unchanged notes. Never merge just because wording is similar. " +
      "Do not store the current request, step-by-step plans for this turn, or anything readable from the code, project docs, or git history. " +
      "Use action='delete' with id to remove a memory that is no longer true.",
    parameters: updateMemorySchema,
    execute: async (args, _ctx: ToolContext): Promise<ToolResult> => {
      if (args.action === "delete") {
        const deleted = await deleteMemory(memoryPath, args.id!);
        if (deleted) {
          const output = `Memory deleted: ${args.id}`;
          return {
            output,
            render: createUpdateMemoryRenderPayload(args, output, false),
            metadata: { action: "delete", id: args.id, deleted: true },
          };
        }
        const output = `Memory not found: ${args.id}`;
        return {
          output,
          render: createUpdateMemoryRenderPayload(args, output, false),
          metadata: { action: "delete", id: args.id, deleted: false },
        };
      }

      if (args.action === "patch") {
        const entry = await patchMemory(memoryPath, {
          id: args.id!,
          oldText: args.old_text!,
          content: args.content!,
          description: args.description,
        });
        const output = `Memory patched: ${entry.id} [${entry.type}] ${entry.description}`;
        return {
          output,
          render: createUpdateMemoryRenderPayload(args, output, false),
          metadata: { action: "patch", memoryId: entry.id, updated: true, status: "updated" },
        };
      }

      const { entry, status } = await upsertMemory(memoryPath, {
        id: args.id,
        type: args.type!,
        name: args.name,
        description: args.description,
        content: args.content!,
        sessionId,
      });
      const output = `${UPSERT_OUTPUT_PREFIX[status]}: ${entry.id} [${entry.type}] ${entry.description}`;
      return {
        output,
        render: createUpdateMemoryRenderPayload(args, output, false),
        metadata: { action: "upsert", memoryId: entry.id, updated: status !== "created", status },
      };
    },
  };
}
