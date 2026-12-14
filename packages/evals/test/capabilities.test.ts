// @summary Capability support classification and the catalog cost policy

import { describe, expect, test } from "bun:test";
import { listModels } from "@diligent/core/model-registry";
import { capabilitySupport, createCapabilityCostPolicy, EXPENSIVE_INPUT_COST_PER_1M } from "../src/capabilities";

describe("createCapabilityCostPolicy", () => {
  const expensive = EXPENSIVE_INPUT_COST_PER_1M;
  const policy = createCapabilityCostPolicy([
    { provider: "anthropic", modelId: "older-expensive", inputCostPer1M: expensive, releasedAt: "2025-12-01" },
    { provider: "anthropic", modelId: "cheap", inputCostPer1M: expensive / 4 },
    { provider: "anthropic", modelId: "newest-expensive", inputCostPer1M: expensive * 2, releasedAt: "2026-01-01" },
    { provider: "chatgpt", modelId: "subscription" },
  ]);

  test("runs only the newest expensive model per provider, without compaction", () => {
    const anthropic = (modelId: string) => ({ provider: "anthropic" as const, modelId });
    expect(policy(anthropic("newest-expensive"), "web_search")).toBeUndefined();
    expect(policy(anthropic("newest-expensive"), "compaction")).toContain("skip compaction");
    expect(policy(anthropic("older-expensive"), "basic_response")).toContain("(newest-expensive)");
    expect(policy(anthropic("cheap"), "compaction")).toBeUndefined();
  });

  test("ties and missing dates select the same expensive card regardless of catalog order", () => {
    const a = { provider: "openai" as const, modelId: "a", inputCostPer1M: expensive };
    const b = { ...a, modelId: "b" };
    for (const releasedAt of [undefined, "2026-01-01"]) {
      const cards = [a, b].map((card) => ({ ...card, releasedAt }));
      const winners = [cards, cards.toReversed()].map((order) => {
        const skip = createCapabilityCostPolicy(order);
        return order.filter((card) => !skip(card, "basic_response"));
      });
      expect(winners[0]).toHaveLength(1);
      expect(winners[1]).toEqual(winners[0]);
    }
  });

  test("models without a token price, such as subscriptions, are never skipped", () => {
    expect(policy({ provider: "chatgpt", modelId: "subscription" }, "compaction")).toBeUndefined();
  });
});

describe("capabilitySupport", () => {
  test("image generation is offered only on the ChatGPT OAuth path", () => {
    for (const provider of ["openai", "anthropic", "gemini"] as const)
      for (const model of listModels(provider))
        expect(capabilitySupport(model, "image_generation").supported, `${provider}/${model.modelId}`).toBe(false);
    for (const model of listModels("chatgpt"))
      expect(capabilitySupport(model, "image_generation").supported).toBe(true);
  });

  test("adapters without native search do not fail the grounding probe", () => {
    for (const provider of ["vertex", "zai-coding-plan"] as const) {
      expect(capabilitySupport({ provider }, "web_search").supported).toBe(false);
      expect(capabilitySupport({ provider }, "basic_response").supported).toBe(true);
    }
  });

  test("image reading follows the model card's vision declaration", () => {
    expect(capabilitySupport({ provider: "openai", supportsVision: false }, "image_read").supported).toBe(false);
    expect(capabilitySupport({ provider: "openai", supportsVision: true }, "image_read").supported).toBe(true);
  });
});
