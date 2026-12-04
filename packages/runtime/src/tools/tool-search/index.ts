// @summary Deep module facade applying client-executed tool_search with lazy BM25 discovery

import {
  CLIENT_TOOL_SEARCH_NAME,
  countFittingToolSearchResults,
  type FunctionToolDefinition,
} from "@diligent/core/provider-contract";
import { type ObjectJsonSchema, type Tool, type ToolResult, toToolInputSchema } from "@diligent/core/tool-contract";
import { z } from "zod";
import { type Bm25Document, type Bm25Index, createBm25Index } from "./bm25";
import { type ClassifiedToolEntry, classifyToolExposure, type ToolSearchGroup, type ToolSearchPolicy } from "./policy";
import { extractNestedParameterNames } from "./schema-parameters";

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
const MAX_SEARCH_RESULT_BYTES = 32 * 1024;
const DEFAULT_MAX_DIRECTORY_BYTES = 8_192;

const ToolSearchParams = z.object({
  query: z
    .string()
    .optional()
    .describe("Keywords or a tool name. Omit to browse a group, or pass a group id here for a group listing."),
  group: z.string().trim().min(1).optional().describe("Restrict the search to this deferred group id."),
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

function extractParameterNames(schema: ObjectJsonSchema): string[] {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") return [];
  return Object.keys(properties);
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
    const header = meta ? `- ${groupId} (${meta.label} — ${meta.description})` : `- ${groupId}`;
    return `${header}: ${names.join(", ")}`;
  });

  const directory = truncateUtf8Bytes(lines.join("\n"), maxDirectoryBytes);

  return [
    "Search deferred tools by keyword or tool name. Pass a group id to browse its tools or restrict a keyword search. Use the returned offset to continue the same search.",
    "Some specialized tools are omitted from the initial tool list to keep context compact; always call `tool_search` before attempting to use any tool listed below.",
    "",
    "Deferred tool groups:",
    directory,
  ].join("\n");
}

function buildLazyBm25Searcher(deferred: readonly ClassifiedToolEntry[], groups: readonly ToolSearchGroup[]) {
  const byName = new Map(deferred.map((entry) => [entry.tool.name, entry]));
  const groupDescriptions = new Map(groups.map((group) => [group.id, group.description]));
  const byExactGroup = new Map<string, ClassifiedToolEntry[]>();
  for (const entry of deferred) {
    const list = byExactGroup.get(entry.groupId.toLowerCase()) ?? [];
    list.push(entry);
    byExactGroup.set(entry.groupId.toLowerCase(), list);
  }

  for (const entries of byExactGroup.values()) {
    entries.sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  }

  const indexes = new Map<readonly ClassifiedToolEntry[], Bm25Index>();
  return function search(query: string, group: string | undefined, offset: number, limit: number) {
    const groupEntries = byExactGroup.get((group ?? query).toLowerCase());
    if (group !== undefined && !groupEntries) return undefined;
    const end = offset + limit;
    if (groupEntries && (!query || group === undefined)) return groupEntries.slice(offset, end);

    const candidates = groupEntries ?? deferred;
    let index = indexes.get(candidates);
    if (!index) {
      const docs: Bm25Document[] = candidates.map((entry) => {
        const schema = toToolInputSchema(entry.tool);
        const parameterNames = extractParameterNames(schema);
        return {
          id: entry.tool.name,
          name: entry.tool.name,
          group: `${entry.groupId} ${entry.groupLabel}`,
          groupDescription: groupDescriptions.get(entry.groupId),
          description: entry.tool.description,
          parameterNames,
          nestedParameterNames: extractNestedParameterNames(schema, parameterNames),
        };
      });
      index = createBm25Index(docs);
      indexes.set(candidates, index);
    }

    return index
      .search(query, end)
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
  provider: "openai" | "chatgpt" = "openai",
): Tool[] {
  if (policy.mode === "off") return [...tools];
  if (tools.some((tool) => tool.name === CLIENT_TOOL_SEARCH_NAME)) return [...tools];

  const classified = classifyToolExposure(tools, policy);
  if (classified.deferred.length === 0) return [...tools];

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
      const group = args.group?.trim();
      if (!query && !group) {
        return {
          output: "Provide a search query or a deferred group id.",
          loadedTools: [],
          metadata: { error: true },
        };
      }
      const requestedLimit = args.limit ?? defaultLimit;
      const clampedLimit = Math.max(1, Math.min(requestedLimit, maxLimit));
      const offset = args.offset ?? 0;
      const matches = search(query, group, offset, clampedLimit + 1);
      if (!matches) {
        return {
          output: `Unknown deferred group "${displaySearchTerm(group ?? "")}". Use a group id from the tool_search description.`,
          loadedTools: [],
          metadata: { error: true },
        };
      }

      if (matches.length === 0) {
        let output = `No deferred tools matched "${displaySearchTerm(query)}". Retry with keywords or a group id from the tool_search description.`;
        if (offset > 0) output = `No tools on this page at offset ${offset}. Retry from offset 0.`;
        return { output, loadedTools: [] };
      }

      const candidates = matches.slice(0, clampedLimit).map((entry) => toFunctionToolDefinition(entry.tool));
      const count = countFittingToolSearchResults(candidates, {
        callId: ctx.toolCallId,
        offset,
        provider,
        hasMore: matches.length > candidates.length,
        maxBytes: MAX_SEARCH_RESULT_BYTES,
      });
      if (count === 0) {
        return {
          output: `Cannot load "${displaySearchTerm(candidates[0]!.name)}" within the ${MAX_SEARCH_RESULT_BYTES}-byte search result budget on this page.`,
          loadedTools: [],
          metadata: { reason: "result_too_large", ...(matches.length > 1 && { nextOffset: offset + 1 }) },
        };
      }
      const loadedTools = candidates.slice(0, count);
      return {
        output: `Loaded ${loadedTools.length} tool(s): ${loadedTools.map((t) => t.name).join(", ")}`,
        loadedTools,
        ...(matches.length > loadedTools.length && { metadata: { nextOffset: offset + loadedTools.length } }),
      };
    },
  };

  const deferredTools = classified.deferred.map(
    ({ tool }): Tool => ({
      ...tool,
      exposure: "deferred",
    }),
  );

  return [...classified.eager, searchTool, ...deferredTools];
}
