// @summary Tests for createAppServerConfig factory — validates config assembly and override merging
import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalImageLoader } from "@diligent/core/image-contract";
import { getDefaultModelRef } from "@diligent/core/model-registry";
import type { ImageGenerationFn, Model, SystemSection } from "@diligent/core/provider-contract";
import { ProviderManager } from "@diligent/core/provider-contract";
import type { Tool, ToolOutputFileStore } from "@diligent/core/tool-contract";
import { z } from "zod";
import { getBuiltinAgentDefinitions } from "../../src/agent/agent-types";
import { createAppServerConfig, filterToolsByMode } from "../../src/app-server/factory";
import { createYoloPermissionEngine } from "../../src/approval";
import type { RuntimeConfig } from "../../src/config/runtime";
import { toolOutputStore } from "../../src/infrastructure";

import { upsertMemory } from "../../src/memory/repository";
import type { BundledToolProvider, BundledToolProviderContext } from "../../src/tools/bundled-provider";
import { makeAssistant, makeStreamFn } from "../helpers/collab";

mock.module("@test/factory-plugin", () => ({
  manifest: { name: "@test/factory-plugin", apiVersion: "1.0", version: "0.1.0" },
  createTools: () => [
    {
      name: "factory_plugin_tool",
      description: "Factory plugin tool",
      parameters: z.object({}),
      execute: async () => ({ output: "ok" }),
    },
  ],
}));

const TEST_ANTHROPIC_MODEL_ID = "claude-sonnet-5";

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 500): Promise<void> {
  const startedAt = Date.now();
  while (!(await condition())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeRuntimeConfig(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  const providerManager = new ProviderManager({});
  const model: Model = {
    modelId: TEST_ANTHROPIC_MODEL_ID,
    provider: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsThinking: false,
  };
  return {
    model,
    mode: "default",
    effort: "medium",
    reminders: { planIntervalTurns: 0, memoryIntervalTurns: 0 },
    systemPrompt: [{ label: "base", content: "test" }],
    streamFunction: () => {
      throw new Error("not implemented");
    },
    diligent: {},
    sources: [],
    configLayers: {},
    discoveredSkills: [],
    skills: [],
    compaction: {
      enabled: true,
      reservePercent: 16,
      timeoutMs: 180000,
    },
    permissionEngine: createYoloPermissionEngine(),
    providerManager,
    agents: [],
    agentDefinitions: [],
    authStore: { mode: "auto" },
    ...overrides,
  };
}

const tempHomes: string[] = [];

afterEach(async () => {
  await Promise.all(tempHomes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createAppServerConfig", () => {
  it("refreshes memory guidance from the mode-filtered catalog and propagates shared instructions to children", async () => {
    const root = await mkdtemp(join(tmpdir(), "prompt-assembly-"));
    tempHomes.push(root);
    const observed: string[] = [];
    const shared = { label: "instructions", content: "Synthetic repository rule: preserve the anchor." };
    const stream = makeStreamFn([makeAssistant("inspected")]);
    const runtimeConfig = makeRuntimeConfig({
      agentDefinitions: getBuiltinAgentDefinitions(),
      systemPrompt: [
        { label: "base", content: "Shared baseline" },
        shared,
        { label: "memory_instruction", content: "Stale write instruction" },
      ],
      streamFunction: (model, context, options) => {
        observed.push(context.systemPrompt.map((section) => section.content).join("\n"));
        return stream(model, context, options);
      },
    });
    const config = createAppServerConfig({ cwd: root, runtimeConfig });
    const agent = await config.createAgent({
      cwd: root,
      mode: "plan",
      effort: "medium",
      model: runtimeConfig.model,
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    const instruction = agent.systemPrompt.find((section) => section.label === "memory_instruction")?.content ?? "";
    expect(instruction).toContain("search_memory");
    expect(instruction).not.toContain("update_memory");
    expect(instruction).not.toContain("Stale write instruction");
    const child = agent.registry!.spawn({
      prompt: "Inspect the requested files",
      description: "Inspection",
      agentType: "general",
    });
    await agent.registry!.wait([child.threadId], 5000);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toContain(shared.content);
    expect(observed[0]).toContain("Plan Mode");
    expect(observed[0]).not.toContain("update_memory");
  });

  it("retries project storage on the next agent creation after a failed load", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-path-recovery-"));
    tempHomes.push(cwd);
    const sessions = join(cwd, ".diligent", "sessions");
    await mkdir(join(cwd, ".diligent"));
    await writeFile(sessions, "blocked");
    const runtimeConfig = makeRuntimeConfig();
    const config = createAppServerConfig({ cwd, runtimeConfig });
    const create = () =>
      config.createAgent({
        cwd,
        mode: "default",
        effort: "medium",
        model: runtimeConfig.model,
        approve: async () => ({ decision: "once" }),
        ask: async () => null,
      });
    await expect(create()).rejects.toThrow("Expected directory");

    await rm(sessions);
    const agent = await create();
    expect(agent.systemPrompt).toContainEqual({ label: "base", content: "test" });
  });

  it("produces a valid config from a minimal RuntimeConfig", () => {
    const runtimeConfig = makeRuntimeConfig();
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

    expect(config.cwd).toBe("/tmp/test");
    expect(config.pluginDiscovery).toBe("global");
    expect(config.resolvePaths).toBeTypeOf("function");
    expect(config.createAgent).toBeTypeOf("function");
    expect(config.compaction).toEqual(runtimeConfig.compaction);
    expect(config.providerManager).toBe(runtimeConfig.providerManager);
    expect(config.authStore).toEqual(runtimeConfig.authStore);
    expect(config.permissionEngine).toBe(runtimeConfig.permissionEngine);
    expect(config.modelConfig).toBeDefined();
    expect(config.modelConfig?.currentModel).toMatchObject({ provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID });
    expect(config.defaultEffort).toBe("medium");
  });

  it("propagates explicit plugin discovery through config and agent assembly", async () => {
    const runtimeConfig = makeRuntimeConfig({
      diligent: { tools: { plugins: [{ package: "@test/factory-plugin", enabled: true }] } },
    });
    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      pluginDiscovery: "explicit",
    });

    expect(config.pluginDiscovery).toBe("explicit");
    const agent = await config.createAgent({
      cwd: "/tmp/test",
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    expect(agent.tools.map((tool) => tool.name)).toContain("factory_plugin_tool");
  });

  it("injects a local image loader bound to the main agent cwd", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "diligent-main-image-loader-"));
    tempHomes.push(projectRoot);
    await writeFile(join(projectRoot, "image.png"), "main-image");
    const config = createAppServerConfig({ cwd: projectRoot, runtimeConfig: makeRuntimeConfig() });
    const agent = await config.createAgent({
      cwd: projectRoot,
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    const loader = (agent as unknown as { localImageLoader?: LocalImageLoader }).localImageLoader;

    const bytes = await loader?.load({ type: "local_image", path: "image.png", mediaType: "image/png" });

    expect(Buffer.from(bytes!).toString("utf8")).toBe("main-image");
  });

  it("injects an optional tool output store while preserving the production default", async () => {
    const injectedStore: ToolOutputFileStore = { save: async () => "/tmp/injected-output.txt" };
    const request = {
      cwd: "/tmp/test",
      mode: "default" as const,
      effort: "medium" as const,
      model: { provider: "anthropic" as const, modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" as const }),
      ask: async () => null,
    };

    const defaultAgent = await createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig: makeRuntimeConfig(),
    }).createAgent(request);
    const injectedAgent = await createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig: makeRuntimeConfig(),
      toolOutputStore: injectedStore,
    }).createAgent(request);

    expect((defaultAgent as unknown as { toolOutputStore?: ToolOutputFileStore }).toolOutputStore).toBe(
      toolOutputStore,
    );
    expect((injectedAgent as unknown as { toolOutputStore?: ToolOutputFileStore }).toolOutputStore).toBe(injectedStore);
  });

  it("only exposes models for connected providers", () => {
    const runtimeConfig = makeRuntimeConfig();
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

    // No providers connected → picker shows nothing.
    expect(config.modelConfig?.getAvailableModels()).toEqual([]);

    // Connect Anthropic → only Anthropic models appear, not OpenAI's.
    runtimeConfig.providerManager.setApiKey("anthropic", "sk-ant-test");
    const models = config.modelConfig?.getAvailableModels() ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.provider === "anthropic")).toBe(true);
    expect(models.some((m) => m.provider === "openai")).toBe(false);
  });

  it("uses runtimeConfig.effort as defaultEffort", () => {
    const runtimeConfig = makeRuntimeConfig({ effort: "high" });
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });
    expect(config.defaultEffort).toBe("high");
  });

  it("gives a new thread the skills installed in its own cwd after the server started", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    const startupCwd = await mkdtemp(join(tmpdir(), "diligent-factory-startup-"));
    const threadCwd = await mkdtemp(join(tmpdir(), "diligent-factory-thread-"));
    tempHomes.push(fakeHome, startupCwd, threadCwd);
    process.env.HOME = fakeHome;

    try {
      const runtimeConfig = makeRuntimeConfig({ diligent: { tools: { codeMode: "off" } } });
      const config = createAppServerConfig({ cwd: startupCwd, runtimeConfig });

      const skillDir = join(threadCwd, ".diligent", "skills", "FunctionalAsset");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        ["---", "name: functional-asset", "description: Build functional assets", "---", "", "# Steps"].join("\n"),
      );

      const agent = await config.createAgent({
        cwd: threadCwd,
        mode: "default",
        effort: "medium",
        model: runtimeConfig.model,
        approve: async () => ({ decision: "once" }),
        ask: async () => null,
      });
      const skillsSection = agent.systemPrompt.find((section) => section.label === "skills")?.content ?? "";
      const skillTool = agent.tools.find((tool) => tool.name === "skill");
      const loaded = await skillTool?.execute(
        { name: "functional-asset" },
        { toolCallId: "tc", signal: new AbortController().signal, abort: () => {} },
      );

      expect(skillsSection).toContain("functional-asset");
      expect(loaded?.output).toContain("# Steps");
      expect(await config.getSkillNames?.(threadCwd)).toEqual(["functional-asset"]);
      expect(await config.getSkillNames?.(startupCwd)).toEqual([]);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("keeps the skill catalog in place of the earlier catalog, or before the agent and instruction sections", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    const cwd = await mkdtemp(join(tmpdir(), "diligent-factory-cwd-"));
    tempHomes.push(fakeHome, cwd);
    process.env.HOME = fakeHome;

    try {
      const skillDir = join(cwd, ".diligent", "skills", "tidy-plan");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        ["---", "name: tidy-plan", "description: Tidy a plan", "---", "", "# Steps"].join("\n"),
      );
      const promptLabels = new Set(["base", "skill_usage_guardrail", "skills", "agents", "instructions"]);
      const labelsFor = async (systemPrompt: SystemSection[]) => {
        const runtimeConfig = makeRuntimeConfig({ systemPrompt, diligent: { tools: { codeMode: "off" } } });
        const agent = await createAppServerConfig({ cwd, runtimeConfig }).createAgent({
          cwd,
          mode: "default",
          effort: "medium",
          model: runtimeConfig.model,
          approve: async () => ({ decision: "once" }),
          ask: async () => null,
        });
        return agent.systemPrompt.map((section) => section.label).filter((label) => promptLabels.has(label));
      };

      expect(
        await labelsFor([
          { label: "base", content: "base" },
          { label: "skill_usage_guardrail", content: "stale guardrail" },
          { label: "skills", content: "stale catalog" },
          { label: "agents", content: "agents" },
        ]),
      ).toEqual(["base", "skills", "agents"]);
      expect(
        await labelsFor([
          { label: "base", content: "base" },
          { label: "instructions", content: "instructions" },
        ]),
      ).toEqual(["base", "skills", "instructions"]);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("merges overrides for toImageUrl and openBrowser", () => {
    const runtimeConfig = makeRuntimeConfig();
    const toImageUrl = (path: string) => `http://localhost/img/${path}`;
    const openBrowser = (url: string) => {
      void url;
    };

    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      overrides: { toImageUrl, openBrowser },
    });

    expect(config.toImageUrl).toBe(toImageUrl);
    expect(config.openBrowser).toBe(openBrowser);
  });

  it("overrides do not clobber core fields", () => {
    const runtimeConfig = makeRuntimeConfig();
    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      overrides: { serverName: "custom" },
    });

    expect(config.serverName).toBe("custom");
    expect(config.createAgent).toBeTypeOf("function");
    expect(config.compaction).toBeDefined();
  });

  it("modelConfig.onModelChange updates runtimeConfig.model and persists the selection", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    tempHomes.push(fakeHome);
    process.env.HOME = fakeHome;

    try {
      const runtimeConfig = makeRuntimeConfig();
      const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

      config.modelConfig?.onModelChange({ provider: "anthropic", modelId: "claude-haiku-5-5" });
      expect(runtimeConfig.model?.modelId).toBe("claude-haiku-5-5");

      const configPath = join(fakeHome, ".diligent", "config.jsonc");
      await waitFor(
        async () =>
          (await Bun.file(configPath).exists()) && (await Bun.file(configPath).text()).includes("claude-haiku-5-5"),
      );
      expect(await Bun.file(configPath).text()).toContain('"modelId": "claude-haiku-5-5"');
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("does not persist thread-scoped model changes to the global config", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    tempHomes.push(fakeHome);
    process.env.HOME = fakeHome;

    try {
      const runtimeConfig = makeRuntimeConfig();
      const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

      config.modelConfig?.onModelChange({ provider: "anthropic", modelId: "claude-haiku-5-5" }, "thread-child");

      expect(runtimeConfig.model?.modelId).toBe(TEST_ANTHROPIC_MODEL_ID);
      const configPath = join(fakeHome, ".diligent", "config.jsonc");
      expect(await Bun.file(configPath).exists()).toBe(false);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("toolConfig.setTools updates runtimeConfig.diligent.tools", () => {
    const runtimeConfig = makeRuntimeConfig();
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

    config.toolConfig?.setTools({
      builtin: { bash: false },
      conflictPolicy: "plugin_wins",
    });
    expect(config.toolConfig?.getTools()).toEqual({
      builtin: { bash: false },
      conflictPolicy: "plugin_wins",
    });
    expect(runtimeConfig.diligent.tools).toEqual({
      builtin: { bash: false },
      conflictPolicy: "plugin_wins",
    });

    config.toolConfig?.setTools(undefined);
    expect(config.toolConfig?.getTools()).toBeUndefined();
    expect(runtimeConfig.diligent.tools).toBeUndefined();
  });

  it("passes bundled tool providers into created runtime agents", async () => {
    const runtimeConfig = makeRuntimeConfig();
    const bundledToolProviders: BundledToolProvider[] = [
      {
        id: "@product/factory-tools",
        createTools: () => [
          {
            name: "factory_bundled_tool",
            description: "Factory bundled tool",
            parameters: z.object({}),
            execute: async () => ({ output: "ok" }),
          },
        ],
      },
    ];
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig, bundledToolProviders });

    const agent = await config.createAgent({
      cwd: "/tmp/test",
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    expect(agent.tools.map((tool) => tool.name)).toContain("factory_bundled_tool");
  });

  it("assembles a selected-provider image capability that resolves the current OAuth login", async () => {
    const runtimeConfig = makeRuntimeConfig();
    const generated = { bytes: new Uint8Array([1]), mediaType: "image/png" as const, requestedModel: "test" };
    const calls: string[] = [];
    const installAuth = (name: string) =>
      runtimeConfig.providerManager.setExternalAuth("chatgpt", {
        isConfigured: () => true,
        getStream: () => runtimeConfig.streamFunction,
        getImageGeneration: () => async () => {
          calls.push(name);
          return generated;
        },
      });
    installAuth("first");
    let generate: ImageGenerationFn | undefined;
    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      bundledToolProviders: [
        {
          id: "image-test",
          createTools: (context) => {
            generate = context.generateImage;
            return [];
          },
        },
      ],
    });
    await config.createAgent({
      cwd: "/tmp/test",
      model: getDefaultModelRef("chatgpt"),
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    expect(generate).toBeDefined();
    installAuth("second");
    expect(await generate!({ prompt: "Coin", model: "test" })).toBe(generated);
    expect(calls).toEqual(["second"]);
  });

  it("assembles a tool-free selected-model text capability scoped to the session", async () => {
    const controller = new AbortController();
    let observed:
      | {
          model: Model;
          context: Parameters<RuntimeConfig["streamFunction"]>[1];
          options: Parameters<RuntimeConfig["streamFunction"]>[2];
        }
      | undefined;
    const responseStream = makeStreamFn([makeAssistant("snapshot summary")]);
    const runtimeConfig = makeRuntimeConfig({
      streamFunction: (model, context, options) => {
        observed = { model, context, options };
        return responseStream(model, context, options);
      },
    });
    let generateText: BundledToolProviderContext["generateText"];
    let sessionId: string | undefined;
    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      bundledToolProviders: [
        {
          id: "text-test",
          createTools: (context) => {
            generateText = context.generateText;
            sessionId = context.sessionId;
            return [];
          },
        },
      ],
    });

    await config.createAgent({
      cwd: "/tmp/test",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
      getSessionId: () => "session-123",
    });

    expect(sessionId).toBe("session-123");
    expect(generateText).toBeDefined();
    expect(
      await generateText!(
        { systemPrompt: "Summarize an immutable snapshot.", prompt: "snapshot bytes" },
        { signal: controller.signal, maxTokens: 77 },
      ),
    ).toBe("snapshot summary");
    expect(observed?.model).toMatchObject({ provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID });
    expect(observed?.context).toMatchObject({
      systemPrompt: [{ label: "system", content: "Summarize an immutable snapshot." }],
      messages: [{ role: "user", content: "snapshot bytes" }],
      tools: [],
    });
    expect(observed?.options).toMatchObject({
      signal: controller.signal,
      maxTokens: 77,
      effort: "low",
      sessionId: "session-123",
    });
  });

  it("rejects an aborted text generation before starting the provider request", async () => {
    let providerCalls = 0;
    const runtimeConfig = makeRuntimeConfig({
      streamFunction: () => {
        providerCalls++;
        throw new Error("provider must not start");
      },
    });
    let generateText: BundledToolProviderContext["generateText"];
    const config = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      bundledToolProviders: [
        {
          id: "text-abort-test",
          createTools: (context) => {
            generateText = context.generateText;
            return [];
          },
        },
      ],
    });
    await config.createAgent({
      cwd: "/tmp/test",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    const controller = new AbortController();
    controller.abort(new Error("summary timeout"));

    await expect(
      generateText!({ systemPrompt: "Summarize.", prompt: "snapshot" }, { signal: controller.signal }),
    ).rejects.toThrow("summary timeout");
    expect(providerCalls).toBe(0);
  });

  it("transforms the final mode-filtered tool list without changing the default path", async () => {
    const runtimeConfig = makeRuntimeConfig();
    const baseline = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });
    const baselineAgent = await baseline.createAgent({
      cwd: "/tmp/test",
      mode: "plan",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });
    let observed: { names: string[]; cwd: string; mode: string; provider: string } | undefined;
    const transformed = createAppServerConfig({
      cwd: "/tmp/test",
      runtimeConfig,
      transformTools: (tools, context) => {
        observed = { names: tools.map((tool) => tool.name), ...context };
        return tools.filter((tool) => tool.name === "read");
      },
    });
    const transformedAgent = await transformed.createAgent({
      cwd: "/tmp/test",
      mode: "plan",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    expect(observed).toEqual({
      names: baselineAgent.tools.map((tool) => tool.name).filter((name) => name !== "exec" && name !== "exec_wait"),
      cwd: "/tmp/test",
      mode: "plan",
      provider: "anthropic",
    });
    expect(observed?.names).not.toContain("bash");
    expect(transformedAgent.tools.map((tool) => tool.name)).toEqual(["read", "exec", "exec_wait"]);
  });

  it("constructs built-in-first Agent-scoped loop hooks once per new Agent", async () => {
    const hookCalls: string[] = [];
    let factoryCalls = 0;
    const runtimeConfig = makeRuntimeConfig({
      reminders: { planIntervalTurns: 2, memoryIntervalTurns: 0 },
      streamFunction: makeStreamFn([makeAssistant("one"), makeAssistant("two")]),
    });
    const bundledToolProviders: BundledToolProvider[] = [
      {
        id: "loop-hooks",
        createTools: () => [],
        createAgentLoopHooks: (context) => {
          factoryCalls++;
          expect(context.agentKind).toBe("main");
          expect(context.sessionId).toBe("session-loop-hooks");
          return [{ id: "product-hook", onPromptStart: () => hookCalls.push("product") }];
        },
      },
    ];
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig, bundledToolProviders });
    const agent = await config.createAgent({
      cwd: "/tmp/test",
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
      getSessionId: () => "session-loop-hooks",
    });

    await agent.prompt({ role: "user", content: "first", timestamp: Date.now() });
    await agent.prompt({ role: "user", content: "second", timestamp: Date.now() });
    expect(factoryCalls).toBe(1);
    expect(hookCalls).toEqual(["product", "product"]);
  });

  it("shows the model a memory reminder after the configured turns without update_memory", async () => {
    const seenByModel: string[] = [];
    const stream = makeStreamFn([makeAssistant("one"), makeAssistant("two")]);
    const runtimeConfig = makeRuntimeConfig({
      reminders: { planIntervalTurns: 0, memoryIntervalTurns: 1 },
      streamFunction: (model, context, options) => {
        seenByModel.push(JSON.stringify(context.messages));
        return stream(model, context, options);
      },
    });
    const agent = await createAppServerConfig({ cwd: "/tmp/test", runtimeConfig }).createAgent({
      cwd: "/tmp/test",
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => "once",
      ask: async () => null,
    });

    await agent.prompt({ role: "user", content: "first", timestamp: Date.now() });
    await agent.prompt({ role: "user", content: "second", timestamp: Date.now() });

    expect(seenByModel).toHaveLength(2);
    expect(seenByModel[0]).not.toContain("update_memory");
    expect(seenByModel[1]).toMatch(/<system-reminder>.*update_memory.*<\/system-reminder>/);
  });

  it.each(["plan", "disabled", "filtered"])("does not nudge a model without memory writes: %s", async (reason) => {
    const cwd = await mkdtemp(join(tmpdir(), "memory-readonly-"));
    tempHomes.push(cwd);
    const inputs: string[] = [];
    const stream = makeStreamFn([makeAssistant("one"), makeAssistant("two")]);
    const runtimeConfig = makeRuntimeConfig({
      diligent: { tools: { codeMode: "off" }, memory: { enabled: reason !== "disabled" } },
      reminders: { planIntervalTurns: 0, memoryIntervalTurns: 1 },
      streamFunction: (model, context, options) => {
        inputs.push(JSON.stringify([context.systemPrompt, context.messages]));
        return stream(model, context, options);
      },
    });
    const config = createAppServerConfig({
      cwd,
      runtimeConfig,
      transformTools: (tools) => tools.filter((tool) => reason !== "filtered" || tool.name !== "update_memory"),
    });
    const agent = await config.createAgent({
      cwd,
      mode: reason === "plan" ? "plan" : "default",
      effort: "medium",
      model: runtimeConfig.model,
      approve: async () => "once",
      ask: async () => null,
    });
    await agent.prompt({ role: "user", content: "first", timestamp: Date.now() });
    await agent.prompt({ role: "user", content: "second", timestamp: Date.now() });
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).not.toContain("update_memory");
    if (reason === "disabled") expect(inputs[1]).not.toContain("search_memory");
    else expect(inputs[1]).toContain("search_memory");
  });

  it("uses the thread project's memory setting, not the startup project's", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-setting-"));
    tempHomes.push(root);
    const cwd = join(root, "other");
    const runtimeConfig = makeRuntimeConfig({ diligent: { tools: { codeMode: "off" } } });
    const config = createAppServerConfig({ cwd: root, runtimeConfig });
    const paths = await config.resolvePaths(cwd);
    await writeFile(join(paths.root, "config.jsonc"), JSON.stringify({ memory: { enabled: false } }));
    await upsertMemory(paths.memory, { type: "project", content: "Private workspace" });
    const agent = await config.createAgent({
      cwd,
      mode: "default",
      effort: "medium",
      model: runtimeConfig.model,
      approve: async () => "once",
      ask: async () => null,
    });
    expect(agent.systemPrompt.some((section) => section.label === "memory")).toBe(false);
    expect(agent.tools.map((tool) => tool.name)).not.toContain("search_memory");
    expect(agent.tools.map((tool) => tool.name)).not.toContain("update_memory");
  });

  it("refreshes provider tools through the same mode, plugin and product filters", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "diligent-tool-refresh-"));
    tempHomes.push(cwd);
    const transformedProviders: string[] = [];
    const config = createAppServerConfig({
      cwd,
      runtimeConfig: makeRuntimeConfig({
        diligent: { tools: { plugins: [{ package: "@test/factory-plugin", enabled: true }] } },
      }),
      pluginDiscovery: "explicit",
      bundledToolProviders: [
        {
          id: "provider-tool",
          createTools: ({ modelProvider }) => [
            {
              name: "provider_tool",
              description: `Tool for ${modelProvider}`,
              parameters: z.object({}),
              execute: async () => ({ output: modelProvider! }),
            },
          ],
        },
      ],
      transformTools: (tools, { provider }) => {
        transformedProviders.push(provider);
        return tools.filter(
          (tool) => tool.name !== "read" && !(provider === "chatgpt" && tool.name === "search_memory"),
        );
      },
    });
    const request = {
      cwd,
      mode: "plan" as const,
      effort: "medium" as const,
      model: getDefaultModelRef("anthropic"),
      approve: async () => ({ decision: "once" as const }),
      ask: async () => null,
    };
    const agent = await config.createAgent(request);
    const previousTools = agent.tools;
    const prompt = agent.systemPrompt;
    expect(prompt.find((section) => section.label === "memory_instruction")?.content).toContain("search_memory");
    const registry = agent.registry!;
    registry.restoreAgent("existing-child", "Child");
    const children = registry.getKnownAgents();
    const paths = await config.resolvePaths(cwd);
    await upsertMemory(paths.memory, { id: "later", type: "project", content: "Saved after startup" });

    await config.refreshAgentTools!(agent, { ...request, model: getDefaultModelRef("chatgpt") });

    const names = agent.tools.map((tool) => tool.name);
    expect(names).toContain("provider_tool");
    expect(names).toContain("factory_plugin_tool");
    expect(names).not.toContain("bash");
    expect(names).not.toContain("read");
    expect(agent.tools.find((tool) => tool.name === "provider_tool")?.description).toBe("Tool for chatgpt");
    expect(previousTools.find((tool) => tool.name === "provider_tool")?.description).toBe("Tool for anthropic");
    expect(transformedProviders).toEqual(["anthropic", "chatgpt"]);
    expect(agent.systemPrompt.filter((section) => section.label !== "memory_instruction")).toEqual(
      prompt.filter((section) => section.label !== "memory_instruction"),
    );
    expect(agent.systemPrompt.some((section) => section.label === "memory_instruction")).toBe(false);
    expect(agent.registry).toBe(registry);
    expect(registry.getKnownAgents()).toEqual(children);
  });

  it("uses the thread's project for its index and on-demand search without injecting matching bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-project-"));
    tempHomes.push(root);
    const cwd = join(root, "other");
    const inputs: string[] = [];
    const stream = makeStreamFn([makeAssistant("done")]);
    const runtimeConfig = makeRuntimeConfig({
      diligent: { tools: { codeMode: "off" } },
      streamFunction: (model, context, options) => {
        inputs.push(JSON.stringify([context.systemPrompt, context.messages]));
        return stream(model, context, options);
      },
    });
    const config = createAppServerConfig({ cwd: root, runtimeConfig });
    for (const project of [root, cwd]) {
      const paths = await config.resolvePaths(project);
      await upsertMemory(paths.memory, {
        id: "release",
        type: "feedback",
        description: project === root ? "Parent policy" : "Local policy",
        content: project === root ? "Parent channel" : "Local channel",
      });
    }
    const agent = await config.createAgent({
      cwd,
      mode: "default",
      effort: "medium",
      model: runtimeConfig.model,
      approve: async () => "once",
      ask: async () => null,
    });
    await agent.prompt({ role: "user", content: "Translate the word release", timestamp: Date.now() });
    expect(inputs[0]).toContain("Local policy");
    expect(inputs[0]).not.toContain("Parent policy");
    expect(inputs[0]).not.toContain("Local channel");
    const search = agent.tools.find((tool) => tool.name === "search_memory")!;
    const result = await search.execute(
      { query: "release" },
      { toolCallId: "lookup", signal: new AbortController().signal, abort() {} },
    );
    expect(result.output).toContain("Local channel");
    expect(result.output).not.toContain("Parent channel");
  });

  it("applies host index defaults below global and project settings, including reload and foreign threads", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-host-"));
    tempHomes.push(root);
    const home = join(root, "home");
    const cwd = join(root, "project");
    const other = join(root, "other");
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const runtimeConfig = makeRuntimeConfig();
      const config = createAppServerConfig({
        cwd,
        runtimeConfig,
        memoryDefaults: {
          maxItems: 1,
          injectionBudget: 256,
          startup: { priorityIds: ["brief"], priorityPrefixes: ["pref."] },
        },
      });
      const index =
        "- [Large](large.md) — " +
        "x".repeat(2000) +
        "\n- [Other](other.md)\n- [Preference](pref.ui.md)\n- [Brief](brief.md)\n- [Current](current.md)\n";
      for (const dir of [cwd, other]) {
        const paths = await config.resolvePaths(dir);
        await writeFile(join(paths.memory, "MEMORY.md"), index);
      }
      const readPrompt = async (dir: string) => {
        const agent = await config.createAgent({
          cwd: dir,
          mode: "default",
          effort: "medium",
          model: getDefaultModelRef("anthropic"),
          approve: async () => "once",
          ask: async () => null,
        });
        return agent.systemPrompt.find((s) => s.label === "memory")?.content ?? "";
      };
      const first = await readPrompt(cwd);
      expect(first).toContain("(brief.md)");
      expect(first).not.toContain("(pref.ui.md)");
      const global = await config.resolvePaths(home);
      await writeFile(
        join(global.root, "config.jsonc"),
        JSON.stringify({
          provider: { auth: { credentialsStore: "ephemeral" } },
          memory: { maxItems: 2, startup: { priorityIds: ["current"] } },
        }),
      );
      await config.reloadConfig!();
      const reloaded = await readPrompt(cwd);
      expect(reloaded).toContain("(current.md)\n- [Preference](pref.ui.md)");
      expect(reloaded).not.toContain("(brief.md)");
      const foreign = await config.resolvePaths(other);
      await writeFile(
        join(foreign.root, "config.jsonc"),
        JSON.stringify({
          memory: { maxItems: 3, startup: { priorityIds: [] } },
        }),
      );
      const overridden = await readPrompt(other);
      expect(overridden).toContain("(pref.ui.md)\n- [Other](other.md)\n- [Brief](brief.md)");
      expect(overridden).not.toContain("(large.md)");
      expect(overridden).not.toContain("(current.md)");
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("starts without a broken index and can still look up a valid note by ID", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "memory-unavailable-"));
    tempHomes.push(cwd);
    const runtimeConfig = makeRuntimeConfig({
      diligent: { tools: { codeMode: "off" } },
      systemPrompt: [
        { label: "base", content: "Base" },
        { label: "memory", content: "Stale index" },
      ],
    });
    const config = createAppServerConfig({ cwd, runtimeConfig });
    const { memory } = await config.resolvePaths(cwd);
    await mkdir(join(memory, "MEMORY.md"));
    await writeFile(join(memory, "release.md"), "---\nmetadata:\n  type: project\n---\n\nUse stable builds.");
    const agent = await config.createAgent({
      cwd,
      mode: "default",
      effort: "medium",
      model: getDefaultModelRef("anthropic"),
      approve: async () => "once",
      ask: async () => null,
    });
    expect(agent.systemPrompt.some((section) => section.label === "memory")).toBe(false);
    const search = agent.tools.find((tool) => tool.name === "search_memory")!;
    const result = await search.execute(
      { id: "release" },
      { toolCallId: "lookup", signal: new AbortController().signal, abort() {} },
    );
    expect(result.output).toContain("Use stable builds.");
  });

  it("reads the latest persisted memory whenever it creates an agent", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "diligent-factory-memory-"));
    tempHomes.push(projectRoot);
    const runtimeConfig = makeRuntimeConfig({
      systemPrompt: [
        { label: "base", content: "test" },
        { label: "memory", content: "stale memory from startup" },
      ],
    });
    const config = createAppServerConfig({ cwd: projectRoot, runtimeConfig });
    const paths = await config.resolvePaths(projectRoot);
    await upsertMemory(paths.memory, {
      id: "package-scripts",
      type: "feedback",
      description: "Use npm for package scripts.",
      content: "Use npm for package scripts.",
    });

    const firstAgent = await config.createAgent({
      cwd: projectRoot,
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    await upsertMemory(paths.memory, {
      id: "package-scripts",
      type: "feedback",
      description: "Use Bun for package scripts.",
      content: "Use Bun for package scripts.",
    });
    const nextSessionAgent = await config.createAgent({
      cwd: projectRoot,
      mode: "default",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    const firstMemory = firstAgent.systemPrompt.filter((section) => section.label === "memory");
    const nextMemory = nextSessionAgent.systemPrompt.filter((section) => section.label === "memory");
    expect(firstMemory).toHaveLength(1);
    expect(firstMemory[0]?.content).toContain("Use npm for package scripts.");
    expect(nextMemory).toHaveLength(1);
    expect(nextMemory[0]?.content).toContain("Use Bun for package scripts.");
    expect(nextMemory[0]?.content).not.toContain("stale memory from startup");
  });

  it("keeps collab registry parent tools aligned with execute mode filtering", async () => {
    const observedChildToolNames: string[][] = [];
    const childStream = makeStreamFn([makeAssistant("child done")]);
    const runtimeConfig = makeRuntimeConfig({
      agentDefinitions: getBuiltinAgentDefinitions(),
      streamFunction: (model, context, options) => {
        observedChildToolNames.push(context.tools.map((tool) => tool.name));
        return childStream(model, context, options);
      },
    });
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });

    const agent = await config.createAgent({
      cwd: "/tmp/test",
      mode: "execute",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    expect(agent.tools.map((tool) => tool.name)).not.toContain("request_user_input");

    const registry = agent.registry!;
    const { threadId } = registry.spawn({ prompt: "inspect", description: "inspect", agentType: "explore" });
    await registry.wait([threadId], 5000);

    expect(observedChildToolNames[0]).toContain("read");
    expect(observedChildToolNames[0]).not.toContain("request_user_input");
  });

  it("keeps nested collab tools available when explicitly enabled after mode filtering", async () => {
    const observedChildToolNames: string[][] = [];
    const childStream = makeStreamFn([makeAssistant("child done")]);
    const runtimeConfig = makeRuntimeConfig({
      agentDefinitions: getBuiltinAgentDefinitions(),
      streamFunction: (model, context, options) => {
        observedChildToolNames.push(context.tools.map((tool) => tool.name));
        return childStream(model, context, options);
      },
    });
    const config = createAppServerConfig({ cwd: "/tmp/test", runtimeConfig });
    const agent = await config.createAgent({
      cwd: "/tmp/test",
      mode: "execute",
      effort: "medium",
      model: { provider: "anthropic", modelId: TEST_ANTHROPIC_MODEL_ID },
      approve: async () => ({ decision: "once" }),
      ask: async () => null,
    });

    const registry = agent.registry!;
    const { threadId } = registry.spawn({
      prompt: "inspect",
      description: "inspect",
      agentType: "general",
      allowNestedAgents: true,
    });
    await registry.wait([threadId], 5000);

    expect(observedChildToolNames[0]).toContain("spawn_agent");
    expect(observedChildToolNames[0]).toContain("wait");
    expect(observedChildToolNames[0]).toContain("send_input");
    expect(observedChildToolNames[0]).toContain("close_agent");
  });
});

describe("reloadConfig", () => {
  const tempProjects: string[] = [];

  afterEach(async () => {
    await Promise.all(tempProjects.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("re-discovers skills from disk and refreshes discovered and active skill snapshots", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    tempHomes.push(fakeHome);
    process.env.HOME = fakeHome;

    const projectRoot = await mkdtemp(join(tmpdir(), "diligent-factory-reload-"));
    tempProjects.push(projectRoot);

    try {
      const runtimeConfig = makeRuntimeConfig();
      const config = createAppServerConfig({ cwd: projectRoot, runtimeConfig });

      const skillDir = join(projectRoot, ".diligent", "skills", "my-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        ["---", "name: my-skill", "description: A reloaded skill", "---", "", "Do the thing."].join("\n"),
      );

      expect(config.reloadConfig).toBeTypeOf("function");
      const result = await config.reloadConfig?.();

      expect(result?.skills).toEqual([{ name: "my-skill", description: "A reloaded skill" }]);
      expect(runtimeConfig.discoveredSkills.map((skill) => skill.name)).toEqual(["my-skill"]);
      expect(runtimeConfig.skills.map((skill) => skill.name)).toEqual(["my-skill"]);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("reload keeps disabled discovered skills out of active skill names", async () => {
    const originalHome = process.env.HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "diligent-factory-home-"));
    tempHomes.push(fakeHome);
    process.env.HOME = fakeHome;

    const projectRoot = await mkdtemp(join(tmpdir(), "diligent-factory-reload-disabled-"));
    tempProjects.push(projectRoot);

    try {
      const runtimeConfig = makeRuntimeConfig();
      const config = createAppServerConfig({ cwd: projectRoot, runtimeConfig });
      const skillDir = join(projectRoot, ".diligent", "skills", "my-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        ["---", "name: my-skill", "description: A reloaded skill", "---", "", "Do the thing."].join("\n"),
      );
      await writeFile(
        join(projectRoot, ".diligent", "config.jsonc"),
        JSON.stringify({ skills: { overrides: { "my-skill": false } } }),
      );

      const result = await config.reloadConfig?.();

      expect(result?.skills).toEqual([]);
      expect(runtimeConfig.discoveredSkills.map((skill) => skill.name)).toEqual(["my-skill"]);
      expect(runtimeConfig.skills).toEqual([]);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });
});

describe("filterToolsByMode", () => {
  function tool(name: string): Tool {
    return { name, description: name, parameters: z.object({}), execute: async () => ({ output: "" }) };
  }

  it("removes mutation tools in plan mode while preserving read-like tools", () => {
    const filtered = filterToolsByMode("plan", [
      tool("read"),
      tool("web_action"),
      tool("catalog_search"),
      tool("mcp_run_tool"),
      tool("bash"),
      tool("write"),
      tool("update_memory"),
    ]).map((entry) => entry.name);

    expect(filtered).toEqual(["read", "web_action", "catalog_search", "mcp_run_tool"]);
  });

  it("removes request_user_input in execute mode", () => {
    const filtered = filterToolsByMode("execute", [
      tool("request_user_input"),
      tool("read"),
      tool("bash"),
      tool("catalog_search"),
    ]).map((entry) => entry.name);

    expect(filtered).toEqual(["read", "bash", "catalog_search"]);
  });

  it("keeps every tool in default mode", () => {
    const filtered = filterToolsByMode("default", [tool("request_user_input"), tool("bash")]).map(
      (entry) => entry.name,
    );
    expect(filtered).toEqual(["request_user_input", "bash"]);
  });
});
