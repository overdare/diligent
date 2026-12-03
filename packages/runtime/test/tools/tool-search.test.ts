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
    expect(tokenizeIdentifierText("studiorpc_vfx_recipe_upsert")).toEqual(["studiorpc", "vfx", "recipe", "upsert"]);
    expect(tokenizeIdentifierText("VFXRecipeEmitter")).toEqual(["vfxrecipe", "emitter"]);
  });

  test("createBm25Index ranks exact tool names and weighted domain matches highest", () => {
    const index = createBm25Index([
      {
        id: "studiorpc_script_edit",
        name: "studiorpc_script_edit",
        group: "script",
        description: "Edit Lua script source",
        parameterNames: ["guid", "old_string", "new_string"],
      },
      {
        id: "studiorpc_vfx_recipe_upsert",
        name: "studiorpc_vfx_recipe_upsert",
        group: "vfx VFX Recipe",
        description: "Create or update VFXRecipe particle layers",
        parameterNames: ["items"],
      },
      {
        id: "studiorpc_collision_update",
        name: "studiorpc_collision_update",
        group: "collision",
        description: "Add or edit collision channel and profile",
        parameterNames: ["change"],
      },
    ]);

    const vfx = index.search("vfx particle recipe", 5);
    expect(vfx[0]?.id).toBe("studiorpc_vfx_recipe_upsert");

    const exact = index.search("studiorpc_collision_update", 5);
    expect(exact[0]?.id).toBe("studiorpc_collision_update");
  });

  test("applyToolSearch preserves immutability, tags deferred tools, supports group and BM25 search, and isolates CodeMode", async () => {
    const coreTool = makeTool("read", "Read local file");
    const vfxTool = makeTool("studiorpc_vfx_recipe_upsert", "Create or update VFXRecipe particle effects", [
      "parentGuid",
      "BaseLayer",
    ]);
    const playTool = makeTool("studiorpc_game_play", "Start PIE playtest simulation");
    const screenshotTool = makeTool("studiorpc_game_screenshot", "Capture game viewport screenshot");
    const originals = [coreTool, vfxTool, playTool, screenshotTool];

    const policy = {
      mode: "client" as const,
      coreTools: new Set(["read"]),
      groups: [
        {
          id: "playtest",
          label: "Playtest",
          description: "Run PIE and capture screenshots",
          tools: ["studiorpc_game_play", "studiorpc_game_screenshot"],
        },
        {
          id: "vfx",
          label: "VFX",
          description: "VFXRecipe effects",
          tools: ["studiorpc_vfx_recipe_upsert"],
        },
      ],
      defaultLimit: 5,
      maxLimit: 8,
    };

    const classified = classifyToolExposure(originals, policy);
    expect(classified.eager.map((t) => t.name)).toEqual(["read"]);
    expect(classified.deferred.map((d) => d.tool.name)).toEqual([
      "studiorpc_vfx_recipe_upsert",
      "studiorpc_game_play",
      "studiorpc_game_screenshot",
    ]);

    const assembled = applyToolSearch(originals, policy);
    // Original tool objects were not mutated
    expect(vfxTool.exposure).toBeUndefined();

    const searchTool = assembled.find((t) => t.name === CLIENT_TOOL_SEARCH_NAME);
    expect(searchTool).toBeDefined();
    expect(searchTool?.modelExposure?.kind).toBe("client_tool_search");
    expect(searchTool?.description).toContain("playtest");
    expect(searchTool?.description).toContain("studiorpc_vfx_recipe_upsert");

    // Deferred clones carry exposure: "deferred"
    const deferredVfx = assembled.find((t) => t.name === "studiorpc_vfx_recipe_upsert");
    expect(deferredVfx?.exposure).toBe("deferred");

    const ctx = {
      toolCallId: "tc-1",
      signal: new AbortController().signal,
      abort: () => {},
    };

    // Exact group lookup loads every tool in that group
    const groupRes = await searchTool!.execute({ query: "playtest" }, ctx);
    expect(groupRes.loadedTools?.map((t) => t.name)).toEqual(["studiorpc_game_play", "studiorpc_game_screenshot"]);

    // BM25 keyword lookup loads matching deferred tool
    const vfxRes = await searchTool!.execute({ query: "particle VFXRecipe", limit: 2 }, ctx);
    expect(vfxRes.loadedTools?.map((t) => t.name)).toEqual(["studiorpc_vfx_recipe_upsert"]);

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
    expect(execTool?.description).not.toContain("studiorpc_vfx_recipe_upsert");
    expect(execTool?.description).not.toContain("BaseLayer");
    expect(withCodeMode.some((t) => t.name === "studiorpc_vfx_recipe_upsert" && t.exposure === "deferred")).toBe(true);
    expect(withCodeMode.some((t) => t.name === CLIENT_TOOL_SEARCH_NAME)).toBe(true);
  });

  test("applyCodeMode with codeMode 'on' keeps tool_search eager/direct and isolates deferred tools", () => {
    const coreTool = makeTool("read", "Read local file");
    const vfxTool = makeTool("studiorpc_vfx_recipe_upsert", "Create or update VFXRecipe particle effects", [
      "parentGuid",
      "BaseLayer",
    ]);
    const playTool = makeTool("studiorpc_game_play", "Start PIE playtest simulation");
    const assembled = applyToolSearch([coreTool, vfxTool, playTool], {
      mode: "client",
      coreTools: new Set(["read"]),
      groups: [
        {
          id: "playtest",
          label: "Playtest",
          description: "Run PIE",
          tools: ["studiorpc_game_play"],
        },
        {
          id: "vfx",
          label: "VFX",
          description: "VFXRecipe effects",
          tools: ["studiorpc_vfx_recipe_upsert"],
        },
      ],
    });

    const withCodeModeOn = applyCodeMode(assembled, {
      codeMode: "on",
      session: new CodeModeSession(),
    });
    const execTool = withCodeModeOn.find((t) => t.name === "exec");
    const searchTool = withCodeModeOn.find((t) => t.name === CLIENT_TOOL_SEARCH_NAME);
    const deferredVfx = withCodeModeOn.find((t) => t.name === "studiorpc_vfx_recipe_upsert");
    const deferredPlay = withCodeModeOn.find((t) => t.name === "studiorpc_game_play");

    expect(execTool).toBeDefined();
    expect(execTool?.description).not.toContain("studiorpc_vfx_recipe_upsert");
    expect(execTool?.description).not.toContain("studiorpc_game_play");
    expect(searchTool).toBeDefined();
    expect(searchTool?.exposure).not.toBe("deferred");
    expect(searchTool?.modelExposure?.kind).toBe("client_tool_search");
    expect(deferredVfx?.exposure).toBe("deferred");
    expect(deferredPlay?.exposure).toBe("deferred");
  });

  test("supportsClientToolSearch identifies OpenAI/ChatGPT providers only", () => {
    expect(supportsClientToolSearch("chatgpt")).toBe(true);
    expect(supportsClientToolSearch("openai")).toBe(true);
    expect(supportsClientToolSearch("anthropic")).toBe(false);
    expect(supportsClientToolSearch("gemini")).toBe(false);
  });
});
