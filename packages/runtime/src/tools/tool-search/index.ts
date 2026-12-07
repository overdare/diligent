// @summary Deep module facade applying client-executed tool_search with lazy BM25 discovery

import {
  CLIENT_TOOL_SEARCH_NAME,
  countFittingToolSearchResults,
  type FunctionToolDefinition,
  type ProviderName,
} from "@diligent/core/provider-contract";
import { type Tool, type ToolResult, toToolInputSchema } from "@diligent/core/tool-contract";
import { z } from "zod";
import { type Bm25Document, type Bm25Index, createBm25Index } from "./bm25";
import {
  type ClassifiedToolEntry,
  classifyToolExposure,
  supportsClientToolSearch,
  type ToolSearchGroup,
  type ToolSearchPolicy,
} from "./policy";
import { extractSearchableSchemaText } from "./schema-parameters";

export {
  type Bm25Document,
  type Bm25Index,
  type Bm25Match,
  createBm25Index,
  tokenizeIdentifierText,
} from "./bm25";
export {
  type ClassifiedToolEntry,
  type ClassifiedTools,
  classifyToolExposure,
  supportsClientToolSearch,
  type ToolSearchGroup,
  type ToolSearchMode,
  type ToolSearchPolicy,
} from "./policy";

export const DEFAULT_TOOL_SEARCH_LIMIT = 5;
export const MAX_TOOL_SEARCH_LIMIT = 12;
const TARGET_PAGE_BYTES = 32 * 1024;
const DEFAULT_MAX_DIRECTORY_BYTES = 8_192;

const ToolSearchParams = z.object({
  query: z.string().describe("Keywords or a tool name to search for across all deferred tools."),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Skip this many matches in the same search. Defaults to 0."),
  limit: z.number().int().positive().optional().describe("Maximum number of tools to load on this page."),
});

function toFunctionToolDefinition(tool: Tool): FunctionToolDefinition {
  return {
    kind: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: toToolInputSchema(tool),
  };
}

function displaySearchTerm(term: string): string {
  if (term.length <= 128) return term;
  return `${term.slice(0, 128)}…`;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let currentBytes = 0;
  for (const line of lines) {
    const nextBytes = encoder.encode(`${line}\n`).byteLength;
    if (currentBytes + nextBytes > maxBytes) break;
    kept.push(line);
    currentBytes += nextBytes;
  }
  return `${kept.join("\n")}\n... (additional deferred tools omitted; refine query to search)`;
}

/**
 * Formats a compact, deterministic directory of deferred tool groups and names so the model
 * knows which specialized capabilities exist before issuing `tool_search`.
 */
export function buildDeferredDirectoryDescription(
  deferred: readonly ClassifiedToolEntry[],
  groups: readonly ToolSearchGroup[],
  maxDirectoryBytes = DEFAULT_MAX_DIRECTORY_BYTES,
): string {
  const groupMeta = new Map(groups.map((group) => [group.id, group]));
  const groupedNames = new Map<string, string[]>();

  for (const entry of deferred) {
    const names = groupedNames.get(entry.groupId) ?? [];
    names.push(entry.tool.name);
    groupedNames.set(entry.groupId, names);
  }

  const orderedIds = [
    ...groups.map((group) => group.id).filter((id) => groupedNames.has(id)),
    ...Array.from(groupedNames.keys()).filter((id) => !groupMeta.has(id)),
  ];

  const lines = orderedIds.map((groupId) => {
    const meta = groupMeta.get(groupId);
    const names = groupedNames.get(groupId) ?? [];
    const header = meta ? `- ${groupId} (${meta.label} — ${meta.description})` : "";
    return header ? `${header}: ${names.join(", ")}` : names.join(", ");
  });

  const directory = truncateUtf8Bytes(lines.join("\n"), maxDirectoryBytes);

  return [
    "Search deferred tools by keyword or tool name. Use the returned offset to continue the same search.",
    "Some specialized tools are omitted from the initial tool list to keep context compact; always call `tool_search` before attempting to use any tool listed below.",
    "",
    "Deferred tools:",
    directory,
  ].join("\n");
}

function buildLazyBm25Searcher(deferred: readonly ClassifiedToolEntry[], groups: readonly ToolSearchGroup[]) {
  const byName = new Map(deferred.map((entry) => [entry.tool.name, entry]));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  let index: Bm25Index | undefined;
  return function search(query: string, offset: number, limit: number) {
    if (!index) {
      const docs: Bm25Document[] = deferred.map((entry) => {
        const { names, descriptions } = extractSearchableSchemaText(toToolInputSchema(entry.tool));
        const group = groupById.get(entry.groupId);
        return {
          id: entry.tool.name,
          name: entry.tool.name,
          description: [entry.tool.description, ...descriptions].join(" "),
          parameterNames: names,
          group: group ? `${group.id} ${group.label}` : "",
          groupDescription: group?.description,
        };
      });
      index = createBm25Index(docs);
    }
    return index
      .search(query, offset + limit)
      .slice(offset)
      .map((match) => byName.get(match.id)!);
  };
}

/**
 * Applies `client` tool search over an assembled tool catalog.
 * Returns the eager tools, a single `tool_search` tool carrying `modelExposure: { kind: "client_tool_search" }`,
 * and immutable clones of deferred tools tagged with `exposure: "deferred"` so the loop keeps them
 * executable in the local registry while omitting them from initial model advertisement.
 */
export function applyToolSearch(
  tools: readonly Tool[],
  policy: ToolSearchPolicy,
  provider: ProviderName = "openai",
): Tool[] {
  if (policy.mode === "off") return [...tools];
  if (
    provider !== "anthropic" &&
    (!supportsClientToolSearch(provider) || tools.some((tool) => tool.name === CLIENT_TOOL_SEARCH_NAME))
  ) {
    return [...tools];
  }

  const classified = classifyToolExposure(tools, policy);
  if (classified.deferred.length === 0) return [...tools];

  const deferredTools = classified.deferred.map(
    ({ tool }): Tool => ({
      ...tool,
      exposure: "deferred",
    }),
  );

  if (provider === "anthropic") return [...classified.eager, ...deferredTools];

  const defaultLimit = policy.defaultLimit ?? DEFAULT_TOOL_SEARCH_LIMIT;
  const maxLimit = policy.maxLimit ?? MAX_TOOL_SEARCH_LIMIT;
  const description = buildDeferredDirectoryDescription(
    classified.deferred,
    policy.groups,
    policy.maxDirectoryBytes ?? DEFAULT_MAX_DIRECTORY_BYTES,
  );
  const search = buildLazyBm25Searcher(classified.deferred, policy.groups);
  const parametersSchema = toToolInputSchema({ parameters: ToolSearchParams });

  const searchTool: Tool<typeof ToolSearchParams> = {
    name: CLIENT_TOOL_SEARCH_NAME,
    description,
    parameters: ToolSearchParams,
    supportParallel: true,
    modelExposure: {
      kind: "client_tool_search",
      name: CLIENT_TOOL_SEARCH_NAME,
      description,
      parameters: parametersSchema,
    },
    async execute(args, ctx): Promise<ToolResult> {
      const query = args.query?.trim() ?? "";
      if (!query) {
        return {
          output: "Provide a search query.",
          loadedTools: [],
          metadata: { error: true },
        };
      }
      const requestedLimit = args.limit ?? defaultLimit;
      const clampedLimit = Math.max(1, Math.min(requestedLimit, maxLimit));
      const offset = args.offset ?? 0;
      const matches = search(query, offset, clampedLimit + 1);

      if (matches.length === 0) {
        let output = `No deferred tools matched "${displaySearchTerm(query)}". Retry with keywords or a tool name.`;
        if (offset > 0) output = `No tools on this page at offset ${offset}. Retry from offset 0.`;
        return { output, loadedTools: [] };
      }

      const loadedTools = matches.slice(0, clampedLimit).map((entry) => toFunctionToolDefinition(entry.tool));
      if (loadedTools.length > 1) {
        const fitting = countFittingToolSearchResults(loadedTools, {
          callId: ctx.toolCallId,
          offset,
          provider,
          hasMore: matches.length > loadedTools.length,
          maxBytes: TARGET_PAGE_BYTES,
        });
        loadedTools.splice(Math.max(1, fitting));
      }
      const nextOffset = matches.length > loadedTools.length ? offset + loadedTools.length : undefined;
      let output = `Loaded ${loadedTools.length} tool(s): ${loadedTools.map((t) => t.name).join(", ")}`;
      if (provider === "gemini" && nextOffset !== undefined) {
        output += ` More tools match. To load the next page, repeat the same search with offset=${nextOffset}.`;
      }
      return {
        output,
        loadedTools,
        ...(nextOffset !== undefined && { metadata: { nextOffset } }),
      };
    },
  };

  return [...classified.eager, searchTool, ...deferredTools];
}
