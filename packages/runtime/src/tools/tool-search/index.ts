// @summary Deep module facade applying Codex-style client-executed tool_search with lazy BM25 discovery

import { CLIENT_TOOL_SEARCH_NAME, type FunctionToolDefinition } from "@diligent/core/provider-contract";
import { type ObjectJsonSchema, type Tool, type ToolResult, toToolInputSchema } from "@diligent/core/tool-contract";
import { z } from "zod";
import { type Bm25Document, type Bm25Index, createBm25Index } from "./bm25";
import { type ClassifiedToolEntry, classifyToolExposure, type ToolSearchGroup, type ToolSearchPolicy } from "./policy";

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
const DEFAULT_MAX_DIRECTORY_BYTES = 8_192;

const ToolSearchParams = z.object({
  query: z.string().describe("Search query (keywords, tool name, or deferred group id)."),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Maximum number of tools to load. Defaults to ${DEFAULT_TOOL_SEARCH_LIMIT}.`),
});

function toFunctionToolDefinition(tool: Tool): FunctionToolDefinition {
  return {
    kind: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: toToolInputSchema(tool),
  };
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
    "Search deferred tools by keyword, tool name, or group id and load their full JSON schemas for direct calling.",
    "Some specialized tools are omitted from the initial tool list to keep context compact; always call `tool_search` before attempting to use any tool listed below.",
    "",
    "Deferred tool groups:",
    directory,
  ].join("\n");
}

function buildLazyBm25Searcher(deferred: readonly ClassifiedToolEntry[]): {
  search(query: string, limit: number): ClassifiedToolEntry[];
} {
  const byName = new Map(deferred.map((entry) => [entry.tool.name, entry]));
  const byExactGroup = new Map<string, ClassifiedToolEntry[]>();
  for (const entry of deferred) {
    const list = byExactGroup.get(entry.groupId.toLowerCase()) ?? [];
    list.push(entry);
    byExactGroup.set(entry.groupId.toLowerCase(), list);
  }

  let index: Bm25Index | undefined;
  const ensureIndex = (): Bm25Index => {
    if (index) return index;
    const docs: Bm25Document[] = deferred.map((entry) => {
      const schema = toToolInputSchema(entry.tool);
      return {
        id: entry.tool.name,
        name: entry.tool.name,
        group: `${entry.groupId} ${entry.groupLabel}`,
        description: entry.tool.description,
        parameterNames: extractParameterNames(schema),
      };
    });
    index = createBm25Index(docs);
    return index;
  };

  return {
    search(query: string, limit: number): ClassifiedToolEntry[] {
      const trimmed = query.trim();
      if (!trimmed) return [];

      const exactGroup = byExactGroup.get(trimmed.toLowerCase());
      if (exactGroup && exactGroup.length > 0) {
        return exactGroup.slice(0, limit);
      }

      const matches = ensureIndex().search(trimmed, limit);
      return matches
        .map((match) => byName.get(match.id))
        .filter((entry): entry is ClassifiedToolEntry => entry !== undefined);
    },
  };
}

/**
 * Applies Codex-style `client` tool search over an assembled tool catalog.
 * Returns the eager tools, a single `tool_search` tool carrying `modelExposure: { kind: "client_tool_search" }`,
 * and immutable clones of deferred tools tagged with `exposure: "deferred"` so the loop keeps them
 * executable in the local registry while omitting them from initial model advertisement.
 */
export function applyToolSearch(tools: readonly Tool[], policy: ToolSearchPolicy): Tool[] {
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
  const searcher = buildLazyBm25Searcher(classified.deferred);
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
    async execute(args): Promise<ToolResult> {
      const query = args.query.trim();
      if (!query) {
        return {
          output: "Search query must not be empty.",
          loadedTools: [],
          metadata: { error: true },
        };
      }
      const requestedLimit = args.limit ?? defaultLimit;
      const clampedLimit = Math.max(1, Math.min(requestedLimit, maxLimit));
      const matched = searcher.search(query, clampedLimit);
      const loadedTools = matched.map((entry) => toFunctionToolDefinition(entry.tool));

      if (loadedTools.length === 0) {
        return {
          output: `No deferred tools matched "${query}". Retry with keywords or a group id from the tool_search description.`,
          loadedTools: [],
        };
      }

      return {
        output: `Loaded ${loadedTools.length} tool(s): ${loadedTools.map((t) => t.name).join(", ")}`,
        loadedTools,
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
