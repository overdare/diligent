// @summary Verifies assistant message timing and usage round-trip through the protocol schema
import { describe, expect, test } from "bun:test";
import { AssistantMessageSchema } from "../src";

const base = {
  role: "assistant",
  content: [],
  model: { provider: "chatgpt", modelId: "gpt-test" },
  usage: { inputTokens: 1, outputTokens: 30, cacheReadTokens: 2, cacheWriteTokens: 0 },
  stopReason: "tool_use",
  timestamp: 1,
} as const;

describe("AssistantMessageSchema timing", () => {
  test("accepts assistant messages persisted before timing and reasoning tokens existed", () => {
    expect(AssistantMessageSchema.parse(base)).toEqual(base);
  });

  test("preserves timing and reasoning tokens instead of stripping them", () => {
    const message = {
      ...base,
      usage: { ...base.usage, reasoningTokens: 25 },
      timing: {
        requestStartedAt: 1_700_000_000_000,
        firstEventMs: 100,
        firstTokenMs: 400,
        firstOutputMs: 900,
        totalMs: 1500,
        attempts: 2,
        retryDelayMs: 250,
        transport: "websocket",
        connectionReused: true,
        chained: true,
        requestBytes: 2048,
        inputItems: 3,
        effort: "high",
        fastMode: false,
      },
    };
    expect(AssistantMessageSchema.parse(message)).toEqual(message);
  });

  test("rejects negative durations", () => {
    const timing = { requestStartedAt: 1, totalMs: 10, firstOutputMs: -1 };
    expect(AssistantMessageSchema.safeParse({ ...base, timing }).success).toBe(false);
  });
});
