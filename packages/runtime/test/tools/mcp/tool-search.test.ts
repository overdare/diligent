// @summary Lazy MCP discovery, exact schema lookup, and run proxy validation

import { describe, expect, test } from "bun:test";
import type { ToolContext } from "@diligent/core/tool-contract";
import type { McpConnectionManager } from "../../../src/tools/mcp/client";
import { createMcpRunTool, createMcpSearchTool } from "../../../src/tools/mcp/tool-search";
import type { McpCallResult, McpCatalogEntry, McpOutputLimit } from "../../../src/tools/mcp/types";
import { applyToolSearch } from "../../../src/tools/tool-search";

const limit: McpOutputLimit = { maxBytes: 1000, warnBytes: 500 };

const catalog: McpCatalogEntry[] = [
  {
    server: "docs",
    tool: "search_docs",
    description: "Search the documentation",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
  },
  {
    server: "docs",
    tool: "create_page",
    description: "Create a documentation page",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  {
    server: "tracker",
    tool: "get_issue",
    description: "Fetch an issue by key",
    inputSchema: { type: "object", properties: { key: { type: "string" } } },
  },
];

const ctx = { signal: new AbortController().signal } as ToolContext;

function fakeManager(onCall: (server: string, tool: string, args: unknown) => McpCallResult): McpConnectionManager {
  return {
    async call(server: string, tool: string, args: unknown): Promise<McpCallResult> {
      return onCall(server, tool, args);
    },
  } as unknown as McpConnectionManager;
}

describe("createMcpSearchTool", () => {
  test("browses compact summaries and filters them by server", async () => {
    const search = createMcpSearchTool(catalog);
    expect(search.description).toContain("docs");
    expect(JSON.parse((await search.execute({}, ctx)).output)).toEqual({
      total: 3,
      matches: catalog.map(({ server, tool, description }) => ({ server, tool, description })),
    });
    const scoped = JSON.parse((await search.execute({ server: "docs" }, ctx)).output);
    expect(scoped.matches.map((entry: { tool: string }) => entry.tool)).toEqual(["search_docs", "create_page"]);
  });

  test("keeps keyword coverage and ranks exact identifiers ahead of description matches", async () => {
    const entries = [{ ...catalog[0]!, tool: "lookup", description: "Fallback for search_docs." }, ...catalog];
    const search = createMcpSearchTool(entries);
    for (const [query, target] of [
      ["search_docs", "search_docs"],
      ["tracker issue", "get_issue"],
      ["documentation page", "create_page"],
    ] as const) {
      const { matches } = JSON.parse((await search.execute({ query }, ctx)).output);
      expect(matches[0].tool).toBe(target);
      expect(matches[0]).not.toHaveProperty("inputSchema");
    }
    expect(JSON.parse((await search.execute({ query: "zzznope" }, ctx)).output)).toEqual({ total: 0, matches: [] });
  });

  test("prefers the whole tool name regardless of word order without dropping qualifiers", async () => {
    const names = ["close_issue_preview", "close_issue", "open_issue", "open-file"];
    const search = createMcpSearchTool(names.map((tool) => ({ ...catalog[0]!, tool })));
    for (const [query, expected] of [
      ["issue close", "close_issue"],
      ["preview issue close", "close_issue_preview"],
      ["file open", "open-file"],
    ] as const) {
      const result = await search.execute({ query }, ctx);
      expect(JSON.parse(result.output).matches[0].tool).toBe(expected);
    }
  });

  test("returns the complete schema only for the exact server and raw name", async () => {
    const inputSchema = { $defs: { title: { type: "string" } }, properties: { name: { $ref: "#/$defs/title" } } };
    const entry = { ...catalog[0]!, server: "archive", inputSchema };
    const search = createMcpSearchTool([...catalog, entry]);
    const detail = await search.execute({ server: entry.server, tool: entry.tool }, ctx);
    expect(JSON.parse(detail.output)).toEqual(entry);
    for (const args of [
      { tool: entry.tool },
      { server: "missing", tool: entry.tool },
      { server: entry.server, tool: "search" },
      { server: entry.server, tool: entry.tool, query: "docs" },
    ]) {
      const rejected = await search.execute(args, ctx);
      expect(rejected.metadata?.error).toBe(true);
      expect(rejected.output).not.toContain("inputSchema");
    }
  });

  test("bounds the advertised directory and pages summaries without losing raw identifiers", async () => {
    const big = Array.from({ length: 100 }, (_, i) => ({
      ...catalog[0]!,
      server: `${"\u754c".repeat(i)}server-${i}`,
      tool: `search_page_${i}`,
      description: "A\n page   of text. ".repeat(100),
    }));
    const search = createMcpSearchTool(big);
    expect(Buffer.byteLength(search.description)).toBeLessThan(1_024);
    expect(search.description).not.toContain("search_page_");
    const seen = [];
    let offset: number | undefined = 0;
    do {
      const page = JSON.parse((await search.execute({ query: "page", offset }, ctx)).output);
      expect(page.total).toBe(big.length);
      expect(page.matches.length).toBeGreaterThan(0);
      expect(page.matches.length).toBeLessThan(big.length);
      for (const match of page.matches) {
        expect(match.description).not.toMatch(/\n| {2}/);
        expect(match.description.length).toBeLessThan(200);
        expect(match).not.toHaveProperty("inputSchema");
        seen.push([match.server, match.tool]);
      }
      if (page.nextOffset !== undefined) expect(page.nextOffset).toBe(offset + page.matches.length);
      offset = page.nextOffset;
    } while (offset !== undefined);
    expect(seen).toEqual(big.map((entry) => [entry.server, entry.tool]));
  });

  test("provider tool search loads the MCP proxy schema, not downstream tool schemas", async () => {
    const proxy = createMcpSearchTool(catalog);
    const tools = applyToolSearch([proxy], { mode: "client", coreTools: new Set(), groups: [] });
    const nativeSearch = tools.find(({ name }) => name === "tool_search")!;
    expect(tools.find(({ name }) => name === proxy.name)?.exposure).toBe("deferred");
    const result = await nativeSearch.execute({ query: proxy.name }, ctx);
    expect(result.loadedTools?.map(({ name }) => name)).toEqual([proxy.name]);
    expect(result.loadedTools?.[0]?.inputSchema.properties).toHaveProperty("tool");
    expect(JSON.stringify(result.loadedTools)).not.toContain("get_issue");
  });
});

describe("createMcpRunTool", () => {
  test("proxies a valid call through the manager", async () => {
    let seen: { server: string; tool: string; args: unknown } | undefined;
    const manager = fakeManager((server, tool, args) => {
      seen = { server, tool, args };
      return { text: "issue body", images: [], isError: false };
    });
    const tool = createMcpRunTool({ catalog, manager, outputLimit: limit });
    const result = await tool.execute({ server: "tracker", tool: "get_issue", args: { key: "example" } }, ctx);
    expect(seen).toEqual({ server: "tracker", tool: "get_issue", args: { key: "example" } });
    expect(result.output).toBe("issue body");
    expect(result.metadata).toMatchObject({ mcpServer: "tracker", mcpTool: "get_issue", isError: false });
    expect(result.maxOutputBytes).toBe(1000);
  });

  test("per-tool maxResultSizeChars overrides the default cap", async () => {
    const withOverride: McpCatalogEntry[] = [
      { server: "docs", tool: "big_tool", inputSchema: { type: "object" }, maxResultSizeChars: 50_000 },
    ];
    const manager = fakeManager(() => ({ text: "ok", images: [], isError: false }));
    const tool = createMcpRunTool({ catalog: withOverride, manager, outputLimit: limit });
    const result = await tool.execute({ server: "docs", tool: "big_tool", args: {} }, ctx);
    expect(result.maxOutputBytes).toBe(50_000);
  });

  test("rejects unknown server/tool without calling the manager", async () => {
    let called = false;
    const manager = fakeManager(() => {
      called = true;
      return { text: "", images: [], isError: false };
    });
    const tool = createMcpRunTool({ catalog, manager, outputLimit: limit });
    const result = await tool.execute({ server: "tracker", tool: "nope", args: {} }, ctx);
    expect(called).toBe(false);
    expect(result.metadata).toMatchObject({ error: true });
    expect(result.output).toContain('Unknown MCP tool "nope"');
  });
});
