// @summary Post-merge probes follow canonical provider/model identities, not aliases or card metadata
import { expect, test } from "bun:test";
import type { ModelRef } from "@diligent/core/provider-contract";
import { selectPushModels } from "../src/push-models";

const existing = { provider: "openai", modelId: "shared", aliases: ["old"] } as const;
const removed = { provider: "chatgpt", modelId: "removed" } as const;
const added = { provider: "chatgpt", modelId: "shared" } as const;

test("a push can add the same ID on different auth paths and several providers at once", () => {
  const hosted: ModelRef[] = [
    { provider: "openai", modelId: "shared" },
    { provider: "anthropic", modelId: "new" },
    { provider: "gemini", modelId: "new" },
    { provider: "zai-coding-plan", modelId: "new" },
    { provider: "vertex", modelId: "new" },
  ];
  expect(selectPushModels([removed], [existing, added, ...hosted.slice(1)], false)).toEqual({
    hosted,
    chatgpt: ["shared"],
  });
  expect(selectPushModels([existing], [existing, added], false)).toEqual({ hosted: [], chatgpt: ["shared"] });
});

test("deletions, alias edits and metadata changes do not start a probe", () => {
  const updated = { ...existing, aliases: ["new"], contextWindow: 123 };
  expect(selectPushModels([existing, removed], [updated], false)).toEqual({ hosted: [], chatgpt: [] });
});

test("a header change rechecks only current OAuth models alongside new hosted models", () => {
  const retained = { provider: "chatgpt", modelId: "retained" } as const;
  const hosted = { provider: "gemini", modelId: "new" } as const;
  expect(selectPushModels([existing, retained, removed], [existing, retained, added, hosted], true)).toEqual({
    hosted: [hosted],
    chatgpt: ["retained", "shared"],
  });
});
