// @summary Lazy MCP exposure — a search tool + a run proxy so tool schemas load on demand

import type { Tool, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import type { RuntimeToolHost } from "../capabilities";
import type { McpConnectionManager } from "./client";
import { callMcpToolWithApproval, resolveMcpOutputLimit } from "./to-tool";
import type { McpCatalogEntry, McpOutputLimit } from "./types";

const PAGE_SIZE = 10;
const MAX_DIRECTORY_BYTES = 512;

const searchParams = z.object({
  query: z.string().optional().describe("Keywords matched against tool names and descriptions."),
  server: z.string().optional().describe("Restrict results to a single MCP server by name."),
  tool: z.string().optional().describe("Exact raw tool name. With server, returns its full input schema."),
  offset: z.number().int().nonnegative().optional().describe("Resume a summary search at its returned nextOffset."),
});

const runParams = z.object({
  server: z.string().describe("MCP server name (as shown by mcp_search_tools)."),
  tool: z.string().describe("Raw tool name on that server (as shown by mcp_search_tools)."),
  args: z.record(z.string(), z.unknown()).optional().describe("Arguments object for the tool."),
});

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Name whole servers that fit the advertised directory; never attach the downstream tool list. */
function serverDirectory(catalog: McpCatalogEntry[]): string {
  const counts = new Map<string, number>();
  for (const { server } of catalog) counts.set(server, (counts.get(server) ?? 0) + 1);
  const names: string[] = [];
  let remaining = MAX_DIRECTORY_BYTES;
  for (const [name, count] of counts) {
    const label = `${name} (${count})`;
    const bytes = Buffer.byteLength(label) + (names.length > 0 ? 2 : 0);
    if (bytes > remaining) continue;
    names.push(label);
    remaining -= bytes;
  }
  if (names.length < counts.size) names.push(`+${counts.size - names.length} more`);
  return names.join(", ");
}

function searchEntries(catalog: McpCatalogEntry[], query: string): McpCatalogEntry[] {
  const terms = query.split(/\s+/);
  const wholeName = terms.length > 1 ? terms.sort().join(" ") : undefined;
  const scored = [];
  for (const entry of catalog) {
    const name = entry.tool.toLowerCase();
    const text = `${entry.server} ${name} ${entry.description ?? ""}`.toLowerCase();
    let hits = 0;
    let nameHits = 0;
    for (const term of terms) {
      if (text.includes(term)) hits++;
      if (name.includes(term)) nameHits++;
    }
    if (!hits) continue;
    let exact = 0;
    if (name === query) exact = 2;
    else if (wholeName && nameHits === terms.length && name.split(/[_-]+/).sort().join(" ") === wholeName) exact = 1;
    scored.push({ entry, exact, hits, nameHits });
  }
  // Preserve catalog order on ties so repeated searches can page through the same results.
  scored.sort((a, b) => b.exact - a.exact || b.hits - a.hits || b.nameHits - a.nameHits);
  return scored.map(({ entry }) => entry);
}

export function createMcpSearchTool(catalog: McpCatalogEntry[]): Tool<typeof searchParams> {
  const directory = serverDirectory(catalog);
  const description =
    "Find tools from connected MCP servers. Browse summaries with an optional query or server. " +
    "Then pass only the chosen server and tool to read its input schema before calling mcp_run_tool." +
    (directory ? ` Servers (tool counts): ${directory}.` : "");

  return {
    name: "mcp_search_tools",
    description,
    parameters: searchParams,
    supportParallel: true,
    async execute({ query, server, tool, offset }): Promise<ToolResult> {
      if (tool !== undefined) {
        if (server === undefined || query !== undefined || offset !== undefined) {
          return { output: "For a schema lookup pass only server and tool.", metadata: { error: true } };
        }
        const entry = catalog.find((e) => e.server === server && e.tool === tool);
        if (!entry) {
          return {
            output: "Unknown server/tool pair. Search summaries for the exact names.",
            metadata: { error: true },
          };
        }
        return {
          output: JSON.stringify({ server, tool, description: entry.description, inputSchema: entry.inputSchema }),
        };
      }

      const pool = server === undefined ? catalog : catalog.filter((entry) => entry.server === server);
      const keywords = query?.trim().toLowerCase();
      const results = keywords ? searchEntries(pool, keywords) : pool;
      const start = offset ?? 0;
      const matches = results.slice(start, start + PAGE_SIZE).map((entry) => ({
        server: entry.server,
        tool: entry.tool,
        description: entry.description ? truncate(entry.description, 160) : undefined,
      }));
      const end = start + matches.length;
      const nextOffset = end < results.length ? end : undefined;
      return { output: JSON.stringify({ total: results.length, matches, nextOffset }) };
    },
  };
}

/**
 * `mcp_run_tool` — execution half of lazy loading. Proxies a call to any advertised MCP tool by
 * `server`/`tool`, reusing the same approval + result mapping as the eager per-tool bridge.
 */
export function createMcpRunTool(args: {
  catalog: McpCatalogEntry[];
  manager: McpConnectionManager;
  host?: RuntimeToolHost;
  outputLimit: McpOutputLimit;
}): Tool {
  const { catalog, manager, host, outputLimit } = args;
  const byKey = new Map(catalog.map((e) => [`${e.server}\u0000${e.tool}`, e]));

  return {
    name: "mcp_run_tool",
    description:
      "Execute a tool on a connected MCP server. Discover the server, tool name and argument " +
      "schema first with mcp_search_tools, then pass the tool's arguments as `args`.",
    parameters: runParams,
    async execute({ server, tool, args: toolArgs }, ctx): Promise<ToolResult> {
      const entry = byKey.get(`${server}\u0000${tool}`);
      if (!entry) {
        return {
          output: `Unknown MCP tool "${tool}" on server "${server}". Use mcp_search_tools to find valid server/tool names.`,
          metadata: { error: true },
        };
      }
      return callMcpToolWithApproval({
        manager,
        host,
        serverName: server,
        toolName: tool,
        approvalToolName: "mcp_run_tool",
        rawArgs: toolArgs ?? {},
        ctx,
        outputLimit: resolveMcpOutputLimit(entry.maxResultSizeChars, outputLimit),
      });
    },
  };
}
