// @summary Tool search mode, declarative core/group policy, and pure exposure classification

import type { ProviderName } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";

/** Runtime strategy for tool advertisement: `off` sends all tools eagerly; `client` defers non-core tools. */
export type ToolSearchMode = "off" | "client";

export interface ToolSearchGroup {
  id: string;
  label: string;
  description: string;
  /** Tool names belonging to this group. Supports exact names only. */
  tools: readonly string[];
}

export interface ToolSearchPolicy {
  mode: ToolSearchMode;
  /** Tools always advertised upfront (`eager`). Provider-builtin tools stay eager automatically. */
  coreTools: ReadonlySet<string>;
  /** Semantic domain groups used in the `tool_search` directory and exact-group lookups. */
  groups: readonly ToolSearchGroup[];
  /** Optional description byte cap for the compact deferred directory advertised in `tool_search`. */
  maxDirectoryBytes?: number;
  /** Default number of tools returned when the model omits `limit`. */
  defaultLimit?: number;
  /** Upper bound for `limit` to protect the prompt context from oversized search results. */
  maxLimit?: number;
}

export interface ClassifiedToolEntry {
  tool: Tool;
  groupId: string;
  groupLabel: string;
}

export interface ClassifiedTools {
  eager: Tool[];
  deferred: ClassifiedToolEntry[];
}

const DEFAULT_DEFERRED_GROUP_ID = "other";
const DEFAULT_DEFERRED_GROUP_LABEL = "Additional tools";

/** Only OpenAI / ChatGPT Responses providers currently understand `{ type: "tool_search", execution: "client" }`. */
export function supportsClientToolSearch(provider: ProviderName): boolean {
  return provider === "chatgpt" || provider === "openai";
}

function buildGroupLookup(groups: readonly ToolSearchGroup[]): Map<string, ToolSearchGroup> {
  const map = new Map<string, ToolSearchGroup>();
  for (const group of groups) {
    for (const toolName of group.tools) {
      if (!map.has(toolName)) {
        map.set(toolName, group);
      }
    }
  }
  return map;
}

/**
 * Partitions an assembled tool list into `eager` (always advertised) and `deferred` (loaded via `tool_search`).
 * Provider-builtin tools (`modelExposure`) always stay eager so provider-native capabilities are preserved.
 */
export function classifyToolExposure(
  tools: readonly Tool[],
  policy: Pick<ToolSearchPolicy, "coreTools" | "groups">,
): ClassifiedTools {
  const groupByTool = buildGroupLookup(policy.groups);
  const eager: Tool[] = [];
  const deferred: ClassifiedToolEntry[] = [];

  for (const tool of tools) {
    if (tool.modelExposure || policy.coreTools.has(tool.name)) {
      eager.push(tool);
      continue;
    }
    const group = groupByTool.get(tool.name);
    deferred.push({
      tool,
      groupId: group?.id ?? DEFAULT_DEFERRED_GROUP_ID,
      groupLabel: group?.label ?? DEFAULT_DEFERRED_GROUP_LABEL,
    });
  }

  return { eager, deferred };
}
