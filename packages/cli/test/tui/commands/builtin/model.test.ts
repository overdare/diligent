// @summary Tests for model command picker filtering behavior based on provider authentication

import { describe, expect, it, mock } from "bun:test";
import { resolveModel } from "@diligent/runtime";
import type { AppConfig } from "../../../../src/config";
import { modelCommand } from "../../../../src/tui/commands/builtin/model";
import type { CommandContext } from "../../../../src/tui/commands/types";
import type { ListPickerItem } from "../../../../src/tui/components/list-picker";

const TEST_ANTHROPIC_MODEL_ID = "claude-sonnet-5";

function makeConfig(modelId: string, providerManager: AppConfig["providerManager"]): AppConfig {
  let ref: { provider: "openai"; modelId: string } | { provider: "anthropic"; modelId: string };
  if (modelId === "gpt-4o") {
    ref = { provider: "openai" as const, modelId: "gpt-6.1-sol" };
  } else if (modelId.startsWith("gpt-")) {
    ref = { provider: "openai" as const, modelId };
  } else {
    ref = { provider: "anthropic" as const, modelId };
  }
  return {
    apiKey: "",
    model: resolveModel(ref),
    systemPrompt: [],
    streamFunction: (() => {
      throw new Error("not used");
    }) as AppConfig["streamFunction"],
    diligent: {},
    sources: [],
    skills: [],
    mode: "default",
    compaction: {
      enabled: true,
      reservePercent: 10,
    },
    providerManager,
  } as AppConfig;
}

function makeContext(config: AppConfig, overrides?: Partial<CommandContext>): CommandContext {
  return {
    app: {
      confirm: async () => true,
      pick: async () => null,
      prompt: async () => null,
      stop: () => {},
      getRpcClient: () => null,
    },
    config,
    threadId: null,
    skills: [],
    registry: {} as CommandContext["registry"],
    requestRender: () => {},
    displayLines: () => {},
    displayError: () => {},
    runAgent: async () => {},
    reload: async () => {},
    currentMode: "default",
    setMode: () => {},
    currentEffort: "medium",
    setEffort: async () => {},
    currentFastMode: false,
    setFastMode: async () => {},
    setModel: async () => {},
    clearChatHistory: () => {},
    clearScreenAndResetRenderer: () => {},
    startNewThread: async () => "thread-1",
    resumeThread: async () => "thread-1",
    deleteThread: async () => true,
    listThreads: async () => [],
    readThread: async () => null,
    onModelChanged: () => {},
    onEffortChanged: () => {},
    ...overrides,
  } as CommandContext;
}

describe("modelCommand picker", () => {
  it.each([
    ["openai", "gpt-6.3-astra"],
    ["chatgpt", "gpt-6.3-astra"],
    ["openai", "gpt-6.2-astra"],
    ["openai", "gpt-6.2-sol"],
    ["chatgpt", "gpt-6.2-astra"],
    ["chatgpt", "gpt-6.2-sol"],
  ] as const)("offers and selects %s/%s while preserving max effort", async (provider, modelId) => {
    const config = makeConfig("gpt-6.1-sol", {
      hasKeyFor: (name: string) => name === provider,
    } as AppConfig["providerManager"]);
    let offered: ListPickerItem[] = [];
    const ctx = makeContext(config, { currentEffort: "max" });
    ctx.app.pick = async ({ items }) => {
      offered = items;
      return items.find((item) => item.value === `${provider}/${modelId}`)?.value ?? null;
    };
    const setEffort = mock(async () => {});
    ctx.setEffort = setEffort;
    await modelCommand.handler(undefined, ctx);
    expect(offered.some((item) => item.value === `${provider}/${modelId}`)).toBe(true);
    expect(config.model).toMatchObject({ provider, modelId, supportsFastMode: true });
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("shows only models for authenticated providers", async () => {
    let capturedItems: ListPickerItem[] = [];

    const providerManager = {
      hasKeyFor: mock((provider: string) => provider === "openai"),
    };

    const config = makeConfig("gpt-4o", providerManager as unknown as AppConfig["providerManager"]);

    const ctx = makeContext(config, {
      app: {
        confirm: async () => true,
        pick: async (options) => {
          capturedItems = options.items;
          return null;
        },
        prompt: async () => null,
        stop: () => {},
        getRpcClient: () => null,
      },
    });

    await modelCommand.handler(undefined, ctx);

    expect(capturedItems.length).toBeGreaterThan(0);
    const modelItems = capturedItems.filter((item) => !item.header && item.value !== "fast-mode");
    expect(modelItems.filter((item) => item.value).every((item) => item.value.startsWith("openai/"))).toBe(true);
    expect(capturedItems.some((item) => item.header && item.label.includes("OpenAI"))).toBe(true);
    expect(capturedItems.some((item) => item.header && item.label.includes("Anthropic"))).toBe(false);
  });

  it("falls back to current provider models when no provider is authenticated", async () => {
    let capturedItems: ListPickerItem[] = [];

    const providerManager = {
      hasKeyFor: mock((_provider: string) => false),
    };

    const config = makeConfig(TEST_ANTHROPIC_MODEL_ID, providerManager as unknown as AppConfig["providerManager"]);

    const ctx = makeContext(config, {
      app: {
        confirm: async () => true,
        pick: async (options) => {
          capturedItems = options.items;
          return null;
        },
        prompt: async () => null,
        stop: () => {},
        getRpcClient: () => null,
      },
    });

    await modelCommand.handler(undefined, ctx);

    expect(capturedItems.length).toBeGreaterThan(0);
    const modelItems = capturedItems.filter((item) => !item.header);
    expect(modelItems.length).toBeGreaterThan(0);
    expect(modelItems.filter((item) => item.value).every((item) => item.value.startsWith("anthropic/"))).toBe(true);
    expect(capturedItems.some((item) => item.header && item.label.includes("Anthropic"))).toBe(true);
    expect(capturedItems.some((item) => item.header && item.label.includes("OpenAI"))).toBe(false);
  });

  it("routes explicit model changes through the thread-aware setter", async () => {
    const providerManager = {
      hasKeyFor: mock((_provider: string) => true),
    };
    const setModel = mock(async (_modelId: string) => {});
    const onModelChanged = mock((_modelId: string) => {});

    const config = makeConfig(TEST_ANTHROPIC_MODEL_ID, providerManager as unknown as AppConfig["providerManager"]);
    const ctx = makeContext(config, {
      threadId: "thread-child",
      setModel,
      onModelChanged,
    });

    await modelCommand.handler("claude-haiku-4-5", ctx);

    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalled();
    expect(onModelChanged).toHaveBeenCalled();
    expect(config.model.modelId).toBe("claude-haiku-4-5-20251001");
  });

  it("preserves xhigh when switching between OpenAI models", async () => {
    const providerManager = {
      hasKeyFor: mock((_provider: string) => true),
    };
    const setEffort = mock(async () => {});
    const onEffortChanged = mock(() => {});
    const config = makeConfig("gpt-6.1-sol", providerManager as unknown as AppConfig["providerManager"]);
    const ctx = makeContext(config, {
      currentEffort: "xhigh",
      setEffort,
      onEffortChanged,
    });

    await modelCommand.handler("openai/gpt-6-astra", ctx);

    expect(config.model.modelId).toBe("gpt-6-astra");
    expect(setEffort).not.toHaveBeenCalled();
    expect(onEffortChanged).not.toHaveBeenCalled();
  });
});

describe("modelCommand missing API key", () => {
  it("asks for the provider key by display name and cancels an explicit switch without one", async () => {
    const config = makeConfig(TEST_ANTHROPIC_MODEL_ID, {
      hasKeyFor: () => false,
    } as unknown as AppConfig["providerManager"]);
    const lines: string[] = [];
    const errors: string[] = [];
    const promptTitles: string[] = [];
    const setModel = mock(async () => {});
    const ctx = makeContext(config, {
      displayLines: (l) => lines.push(...l),
      displayError: (msg) => errors.push(msg),
      setModel,
    });
    ctx.app.prompt = async (options) => {
      promptTitles.push(options.title);
      return null;
    };

    await modelCommand.handler("openai/gpt-6-astra", ctx);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("No API key for OpenAI. Please enter one:");
    expect(promptTitles).toEqual(["OpenAI API Key"]);
    expect(errors).toEqual(["Model switch cancelled — no API key provided."]);
    expect(setModel).not.toHaveBeenCalled();
    expect(config.model.provider).toBe("anthropic");
  });

  it("asks for the provider key by display name and cancels a picked switch without one", async () => {
    const config = makeConfig(TEST_ANTHROPIC_MODEL_ID, {
      hasKeyFor: () => false,
    } as unknown as AppConfig["providerManager"]);
    const lines: string[] = [];
    const errors: string[] = [];
    const promptTitles: string[] = [];
    const setModel = mock(async () => {});
    const ctx = makeContext(config, {
      displayLines: (l) => lines.push(...l),
      displayError: (msg) => errors.push(msg),
      setModel,
    });
    ctx.app.pick = async ({ items }) => items.find((item) => item.value.startsWith("anthropic/"))?.value ?? null;
    ctx.app.prompt = async (options) => {
      promptTitles.push(options.title);
      return null;
    };

    await modelCommand.handler(undefined, ctx);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("No API key for Anthropic. Please enter one:");
    expect(promptTitles).toEqual(["Anthropic API Key"]);
    expect(errors).toEqual(["Model switch cancelled — no API key provided."]);
    expect(setModel).not.toHaveBeenCalled();
  });
});
