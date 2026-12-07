// @summary Unit tests for BM25 ranking, applyToolSearch facade, and CodeMode deferred-tool isolation

import { describe, expect, test } from "bun:test";
import { CLIENT_TOOL_SEARCH_NAME } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";
import { z } from "zod";
import { CodeModeSession } from "../../src/tools/code-mode/session";
import { applyCodeMode } from "../../src/tools/code-mode/tools";
import {
  applyToolSearch,
  classifyToolExposure,
  createBm25Index,
  supportsClientToolSearch,
  tokenizeIdentifierText,
} from "../../src/tools/tool-search";

function makeTool(name: string, description: string, paramNames: string[] = ["target"]): Tool {
  const shape = Object.fromEntries(paramNames.map((p) => [p, z.string()]));
  return {
    name,
    description,
    parameters: z.object(shape),
    async execute(args) {
      return { output: `${name}:${JSON.stringify(args)}` };
    },
  };
}

describe("BM25 and client tool search", () => {
  test("tokenizeIdentifierText splits snake_case and camelCase identifiers", () => {
    expect(tokenizeIdentifierText("metric_alert_rule_upsert")).toEqual(["metric", "alert", "rule", "upsert"]);
    expect(tokenizeIdentifierText("AlertRuleThreshold")).toEqual(["alert", "rule", "threshold"]);
  });

  test("createBm25Index ranks exact tool names and weighted domain matches highest", () => {
    const index = createBm25Index([
      {
        id: "code_edit",
        name: "code_edit",
        group: "editing",
        description: "Edit source file",
        parameterNames: ["path", "old_string", "new_string"],
      },
      {
        id: "metric_alert_upsert",
        name: "metric_alert_upsert",
        group: "monitoring Monitoring Alerts",
        description: "Create or update AlertRule monitoring thresholds",
        parameterNames: ["items"],
      },
      {
        id: "firewall_rule_update",
        name: "firewall_rule_update",
        group: "security",
        description: "Add or edit network firewall rules",
        parameterNames: ["change"],
      },
    ]);

    for (const query of ["monitoring AlertRule threshold", "alert rule", "alertRule"]) {
      expect(index.search(query, 5)[0]?.id).toBe("metric_alert_upsert");
    }

    const exact = index.search("firewall_rule_update", 5);
    expect(exact[0]?.id).toBe("firewall_rule_update");
  });

  test.each(["openai", "chatgpt", "gemini"] as const)("discovers deferred tools for %s", async (provider) => {
    const coreTool = makeTool("read", "Read local file");
    const alertTool = makeTool("metric_alert_upsert", "Create or update AlertRule monitoring thresholds", [
      "serviceId",
      "threshold",
    ]);
    const deployTool = makeTool("deploy_preview", "Start preview deployment sandbox");
    const captureTool = makeTool("viewport_capture", "Capture preview viewport screenshot");
    const originals = [coreTool, alertTool, deployTool, captureTool];

    const policy = {
      mode: "client" as const,
      coreTools: new Set(["read"]),
      groups: [
        {
          id: "deploy",
          label: "Deployment",
          description: "Run preview deployment and capture viewport screenshots",
          tools: ["deploy_preview", "viewport_capture"],
        },
        {
          id: "monitoring",
          label: "Monitoring",
          description: "AlertRule monitoring metrics",
          tools: ["metric_alert_upsert"],
        },
      ],
      defaultLimit: 5,
      maxLimit: 8,
    };

    const classified = classifyToolExposure(originals, policy);
    expect(classified.eager.map((t) => t.name)).toEqual(["read"]);
    expect(classified.deferred.map((d) => d.tool.name)).toEqual([
      "metric_alert_upsert",
      "deploy_preview",
      "viewport_capture",
    ]);

    const assembled = applyToolSearch(originals, policy, provider);
    // Original tool objects were not mutated
    expect(alertTool.exposure).toBeUndefined();

    const searchTool = assembled.find((t) => t.name === CLIENT_TOOL_SEARCH_NAME);
    expect(searchTool).toBeDefined();
    expect(searchTool?.modelExposure?.kind).toBe("client_tool_search");
    expect(searchTool?.description).toContain("deploy");
    expect(searchTool?.description).toContain("metric_alert_upsert");

    // Deferred clones carry exposure: "deferred"
    const deferredAlert = assembled.find((t) => t.name === "metric_alert_upsert");
    expect(deferredAlert?.exposure).toBe("deferred");

    const ctx = {
      toolCallId: "tc-1",
      signal: new AbortController().signal,
      abort: () => {},
    };

    // Exact group lookup loads every tool in that group
    const groupRes = await searchTool!.execute({ query: "deploy" }, ctx);
    expect(groupRes.loadedTools?.map((t) => t.name)).toEqual(["deploy_preview", "viewport_capture"]);

    // BM25 keyword lookup loads matching deferred tool
    const alertRes = await searchTool!.execute({ query: "monitoring AlertRule", limit: 2 }, ctx);
    expect(alertRes.loadedTools?.map((t) => t.name)).toEqual(["metric_alert_upsert"]);

    // No-match lookup returns empty loadedTools gracefully
    const missRes = await searchTool!.execute({ query: "nonexistent_foobar_xyz" }, ctx);
    expect(missRes.loadedTools).toEqual([]);

    // CodeMode ("only") must NOT leak deferred tool schemas into exec.description,
    // while keeping deferred tools in the returned array so the loop registry can run them.
    const withCodeMode = applyCodeMode(assembled, {
      codeMode: "only",
      session: new CodeModeSession(),
    });
    const execTool = withCodeMode.find((t) => t.name === "exec");
    expect(execTool).toBeDefined();
    expect(execTool?.description).not.toContain("metric_alert_upsert");
    expect(execTool?.description).not.toContain("threshold");
    expect(withCodeMode.some((t) => t.name === "metric_alert_upsert" && t.exposure === "deferred")).toBe(true);
    expect(withCodeMode.some((t) => t.name === CLIENT_TOOL_SEARCH_NAME)).toBe(true);

    const schemaTools = ["catalog_alpha", "catalog_beta"].map((name) => ({
      ...makeTool(name, "Inspect catalog"),
      inputSchema: {
        type: "object" as const,
        $defs: { value: { type: "string", description: "x".repeat(9_000) } },
        properties: { first: { $ref: "#/$defs/value" }, second: { $ref: "#/$defs/value" } },
      },
    }));
    const paginatedSearch = applyToolSearch(schemaTools, { ...policy, coreTools: new Set() }, provider).find(
      (tool) => tool.name === CLIENT_TOOL_SEARCH_NAME,
    )!;
    const page = await paginatedSearch.execute({ query: "catalog", limit: 2 }, ctx);
    expect(page.loadedTools).toHaveLength(provider === "gemini" ? 1 : 2);
    if (provider === "gemini") {
      expect(page.metadata?.nextOffset).toBe(1);
      expect(page.output).toContain("offset=1");
      const nextPage = await paginatedSearch.execute({ query: "catalog", offset: 1, limit: 2 }, ctx);
      expect(nextPage.loadedTools).toHaveLength(1);
      expect(nextPage.loadedTools?.[0]?.name).not.toBe(page.loadedTools?.[0]?.name);
      expect(nextPage.metadata?.nextOffset).toBeUndefined();
      const oversizedSearch = applyToolSearch(
        schemaTools.map((tool) => ({ ...tool, description: `catalog ${"x".repeat(40_000)}` })),
        { ...policy, coreTools: new Set() },
        provider,
      ).find((tool) => tool.name === CLIENT_TOOL_SEARCH_NAME)!;
      const oversized = await oversizedSearch.execute({ query: "catalog", limit: 2 }, ctx);
      expect(oversized.loadedTools).toHaveLength(1);
      expect(oversized.metadata?.nextOffset).toBe(1);
      const unusedDefinitionsSearch = applyToolSearch(
        schemaTools.map((tool) => ({
          ...tool,
          inputSchema: { type: "object", $defs: { unused: { description: "x".repeat(40_000) } }, properties: {} },
        })),
        { ...policy, coreTools: new Set() },
        provider,
      ).find((tool) => tool.name === CLIENT_TOOL_SEARCH_NAME)!;
      expect((await unusedDefinitionsSearch.execute({ query: "catalog", limit: 2 }, ctx)).loadedTools).toHaveLength(2);
    }
  });

  test("applyCodeMode with codeMode 'on' keeps tool_search eager/direct and isolates deferred tools", () => {
    const coreTool = makeTool("read", "Read local file");
    const alertTool = makeTool("metric_alert_upsert", "Create or update AlertRule monitoring thresholds", [
      "serviceId",
      "threshold",
    ]);
    const deployTool = makeTool("deploy_preview", "Start preview deployment sandbox");
    const assembled = applyToolSearch([coreTool, alertTool, deployTool], {
      mode: "client",
      coreTools: new Set(["read"]),
      groups: [
        {
          id: "deploy",
          label: "Deployment",
          description: "Run preview deployment",
          tools: ["deploy_preview"],
        },
        {
          id: "monitoring",
          label: "Monitoring",
          description: "AlertRule monitoring metrics",
          tools: ["metric_alert_upsert"],
        },
      ],
    });

    const withCodeModeOn = applyCodeMode(assembled, {
      codeMode: "on",
      session: new CodeModeSession(),
    });
    const execTool = withCodeModeOn.find((t) => t.name === "exec");
    const searchTool = withCodeModeOn.find((t) => t.name === CLIENT_TOOL_SEARCH_NAME);
    const deferredAlert = withCodeModeOn.find((t) => t.name === "metric_alert_upsert");
    const deferredDeploy = withCodeModeOn.find((t) => t.name === "deploy_preview");

    expect(execTool).toBeDefined();
    expect(execTool?.description).not.toContain("metric_alert_upsert");
    expect(execTool?.description).not.toContain("deploy_preview");
    expect(searchTool).toBeDefined();
    expect(searchTool?.exposure).not.toBe("deferred");
    expect(searchTool?.modelExposure?.kind).toBe("client_tool_search");
    expect(deferredAlert?.exposure).toBe("deferred");
    expect(deferredDeploy?.exposure).toBe("deferred");
  });

  test("supportsClientToolSearch identifies supported client discovery providers", () => {
    expect(supportsClientToolSearch("chatgpt")).toBe(true);
    expect(supportsClientToolSearch("openai")).toBe(true);
    expect(supportsClientToolSearch("anthropic")).toBe(false);
    expect(supportsClientToolSearch("gemini")).toBe(true);

    const tools = [makeTool("read", "Read local files"), makeTool("inspect", "Inspect a remote resource")];
    const policy = { mode: "client" as const, coreTools: new Set(["read"]), groups: [] };
    const hosted = applyToolSearch(tools, policy, "anthropic");
    expect(hosted.map((tool) => tool.name)).toEqual(["read", "inspect"]);
    expect(hosted.filter((tool) => tool.exposure === "deferred").map((tool) => tool.name)).toEqual(["inspect"]);
    expect(applyToolSearch(tools, { ...policy, mode: "off" }, "anthropic")).toEqual(tools);
    expect(applyToolSearch(tools, policy, "vertex")).toEqual(tools);
    expect(applyToolSearch(tools, policy, "zai-coding-plan")).toEqual(tools);
  });
});
