// @summary describe_tools: on-demand declarations for deferred nested tools kept out of the model's tool list

import type { Tool } from "@diligent/core/tool-contract";
import { z } from "zod";
import {
  DESCRIBE_TOOLS_TOOL_NAME,
  EXEC_TOOL_NAME,
  renderNestedToolDeclaration,
  toCodeModeIdentifier,
} from "./description";

/** Most declarations one call returns; a large schema still comes back whole when requested alone. */
const MAX_DESCRIBED_TOOLS = 8;
const MAX_DESCRIBE_OUTPUT_CHARS = 60_000;
const INDEX_SUMMARY_CHARS = 160;

const DescribeToolsParams = z.object({
  names: z.array(z.string()).optional().describe("Deferred tool names to declare, as listed in the index."),
  query: z
    .string()
    .optional()
    .describe("Words to match against deferred tool names and descriptions when the exact names are unknown."),
});

/**
 * Deferred tools stay callable through `exec` but leave the model's tool list, so their schemas are not
 * sent on every request. This tool's description is a fixed index (name plus first sentence), which keeps
 * the request prefix stable; declarations arrive as tool results only when the model asks.
 */
export function createDescribeToolsTool(deferredTools: Tool[]): Tool<typeof DescribeToolsParams> {
  const index = deferredTools.map((tool) => `- \`${toCodeModeIdentifier(tool.name)}\`: ${summarize(tool.description)}`);
  return {
    name: DESCRIBE_TOOLS_TOOL_NAME,
    description: [
      `Returns the description and TypeScript declaration of deferred tools. They are callable only inside \`${EXEC_TOOL_NAME}\` as \`tools.<name>(args)\`; read a tool's declaration before its first call.`,
      "Deferred tools:",
      ...index,
    ].join("\n"),
    parameters: DescribeToolsParams,
    supportParallel: true,
    async execute(args) {
      const matches = matchDeferredTools(deferredTools, args.names, args.query);
      if (matches.length === 0) {
        return {
          output: `No deferred tool matches. Deferred tools: ${deferredTools.map((tool) => `\`${toCodeModeIdentifier(tool.name)}\``).join(", ")}.`,
        };
      }
      const sections: string[] = [];
      let chars = 0;
      const omitted: string[] = [];
      for (const tool of matches) {
        const section = renderNestedToolDeclaration(tool);
        const fits = sections.length < MAX_DESCRIBED_TOOLS && chars + section.length <= MAX_DESCRIBE_OUTPUT_CHARS;
        if (sections.length > 0 && !fits) {
          omitted.push(`\`${toCodeModeIdentifier(tool.name)}\``);
          continue;
        }
        sections.push(section);
        chars += section.length;
      }
      if (omitted.length > 0) sections.push(`Not shown (request by name): ${omitted.join(", ")}.`);
      return { output: sections.join("\n\n") };
    },
  };
}

function summarize(description: string): string {
  const firstSentence = description.trim().split(/(?<=[.!?])\s/, 1)[0] ?? "";
  if (firstSentence.length <= INDEX_SUMMARY_CHARS) return firstSentence;
  return `${firstSentence.slice(0, INDEX_SUMMARY_CHARS - 1)}…`;
}

function matchDeferredTools(tools: Tool[], names: string[] | undefined, query: string | undefined): Tool[] {
  if (names && names.length > 0) {
    const wanted = new Set(names);
    return tools.filter((tool) => wanted.has(tool.name) || wanted.has(toCodeModeIdentifier(tool.name)));
  }
  const terms = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  return tools.filter((tool) => {
    const text = `${tool.name} ${tool.description}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
