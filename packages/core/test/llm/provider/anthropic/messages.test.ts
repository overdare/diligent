// @summary Tests for Anthropic message conversion and replay filtering
import { describe, expect, test } from "bun:test";
import { AssistantMessageSchema } from "@diligent/protocol";
import {
  appendAnthropicConvertedMessage,
  applyAnthropicLastUserCacheBreakpoint,
  buildAnthropicCompactionPrefix,
  convertMessages,
} from "../../../../src/llm/provider/anthropic";
import type { Model } from "../../../../src/llm/types";
import type { AssistantMessage, ContentBlock, Message } from "../../../../src/types";

// We test the event mapping logic by creating a mock that simulates
// what createAnthropicStream does internally, without hitting the real SDK.

const TEST_MODEL: Model = {
  modelId: "claude-sonnet-5",
  provider: "anthropic",
  contextWindow: 300_000,
  maxOutputTokens: 16_384,
  supportsThinking: true,
};

function makeAssistantMessage(overrides?: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Hello" }],
    model: TEST_MODEL,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    stopReason: "end_turn",
    timestamp: Date.now(),
    ...overrides,
  };
}

function anthropicWebSearchCall(id: string): ContentBlock {
  return { type: "provider_tool_use", id, provider: "anthropic", name: "web_search", input: { query: "diligent" } };
}

describe("Anthropic message conversion", () => {
  test("exposes pure compaction, coalescing, and cache-breakpoint stages", () => {
    const prefix = buildAnthropicCompactionPrefix({
      type: "compaction",
      content: "summary",
    });
    const appended = appendAnthropicConvertedMessage(prefix, {
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: "ok",
            is_error: false,
          },
        ],
      },
      coalesceWithPreviousUser: true,
    });
    const cached = applyAnthropicLastUserCacheBreakpoint(appended);

    expect(prefix).toEqual([{ role: "user", content: [{ type: "text", text: "summary" }] }]);
    expect(appended).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "summary" },
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: "ok",
            is_error: false,
          },
        ],
      },
    ]);
    expect(cached).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "summary" },
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: "ok",
            is_error: false,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
    expect(appended).not.toBe(cached);
  });

  test("prepends a compaction prefix before follow-up messages", async () => {
    const converted = await convertMessages([{ role: "user", content: "follow-up", timestamp: 1 }], {
      type: "compaction",
      content: " prior compacted context ",
    });

    expect(converted).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "prior compacted context" }],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "follow-up",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  test("coalesces adjacent tool results into one Anthropic user message", async () => {
    const converted = await convertMessages([
      {
        role: "tool_result",
        toolCallId: "tool_1",
        toolName: "first",
        output: "one",
        isError: false,
        timestamp: 1,
      },
      {
        role: "tool_result",
        toolCallId: "tool_2",
        toolName: "second",
        output: "two",
        isError: true,
        timestamp: 2,
      },
    ]);

    expect(converted).toEqual([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: "one",
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "tool_2",
            content: "two",
            is_error: true,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  test("coalesces a tool result after an ordinary user message", async () => {
    const converted = await convertMessages([
      { role: "user", content: "run it", timestamp: 1 },
      {
        role: "tool_result",
        toolCallId: "tool_1",
        toolName: "bash",
        output: "done",
        isError: false,
        timestamp: 2,
      },
    ]);

    expect(converted).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "run it" },
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: "done",
            is_error: false,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  test("keeps text-only tool results as string content", async () => {
    const converted = await convertMessages([
      {
        role: "tool_result",
        toolCallId: "tool_1",
        toolName: "read",
        output: "plain text",
        isError: false,
        timestamp: 1,
      },
    ]);

    expect(converted[0]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool_1",
          content: "plain text",
          is_error: false,
          cache_control: { type: "ephemeral" },
        },
      ],
    });
  });

  test("converts image-bearing tool results with and without text", async () => {
    const image = {
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: "image/png" as const,
        data: "aW1hZ2U=",
      },
    };
    const converted = await convertMessages([
      {
        role: "tool_result",
        toolCallId: "tool_1",
        toolName: "capture",
        output: "caption",
        outputImages: [image],
        isError: false,
        timestamp: 1,
      },
      {
        role: "tool_result",
        toolCallId: "tool_2",
        toolName: "capture",
        output: "",
        outputImages: [image],
        isError: false,
        timestamp: 2,
      },
    ]);

    const blocks = converted[0]?.content;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks).toEqual([
      {
        type: "tool_result",
        tool_use_id: "tool_1",
        content: [
          { type: "text", text: "caption" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "aW1hZ2U=",
            },
          },
        ],
        is_error: false,
      },
      {
        type: "tool_result",
        tool_use_id: "tool_2",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "aW1hZ2U=",
            },
          },
        ],
        is_error: false,
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  const frame = (data: string) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data },
  });

  test.each(["capture failed", ""])("sends partial images outside the error result on replay: %p", async (output) => {
    const image = frame("aW1hZ2U=");
    const failure: Message = {
      role: "tool_result",
      toolCallId: "capture_1",
      toolName: "capture",
      isError: true,
      output,
      outputImages: [image],
      timestamp: 2,
    };
    const history: Message[] = [
      makeAssistantMessage({
        content: [{ type: "tool_call", id: "capture_1", name: "capture", input: {} }],
        stopReason: "tool_use",
      }),
      failure,
    ];

    const first = await convertMessages(history);
    const replay = await convertMessages([...history, { role: "user", content: "Continue", timestamp: 3 }]);
    for (const request of [first, replay]) {
      expect(request[1].content).toMatchObject([
        {
          type: "tool_result",
          tool_use_id: "capture_1",
          is_error: true,
          content: output || expect.stringMatching(/\S/),
        },
        { type: "text", text: expect.stringContaining("capture_1") },
        image,
      ]);
    }
    expect(failure.outputImages).toEqual([image]);
  });

  test("groups parallel results before partial images and identifies each failed call", async () => {
    const calls = ["first", "ok", "last"].map((id) => ({ type: "tool_call" as const, id, name: "exec", input: {} }));
    const results = calls.map(({ id }, index) => ({
      role: "tool_result" as const,
      toolCallId: id,
      toolName: "exec",
      isError: id !== "ok",
      output: id === "ok" ? "done" : "failed",
      outputImages: id === "first" ? [frame("YQ=="), frame("Yg==")] : [frame(id === "ok" ? "Yw==" : "ZA==")],
      timestamp: index + 1,
    }));
    const request = await convertMessages([
      makeAssistantMessage({ content: calls, stopReason: "tool_use" }),
      ...results,
    ]);

    expect(request[1].content).toEqual([
      { type: "tool_result", tool_use_id: "first", is_error: true, content: "failed" },
      {
        type: "tool_result",
        tool_use_id: "ok",
        is_error: false,
        content: [{ type: "text", text: "done" }, frame("Yw==")],
      },
      { type: "tool_result", tool_use_id: "last", is_error: true, content: "failed" },
      { type: "text", text: expect.stringMatching(/exec.*first/) },
      frame("YQ=="),
      frame("Yg=="),
      { type: "text", text: expect.stringMatching(/exec.*last/) },
      { ...frame("ZA=="), cache_control: { type: "ephemeral" } },
    ]);
  });

  test("places the cache breakpoint on the final block of the last user message", async () => {
    const converted = await convertMessages([
      { role: "user", content: "first", timestamp: 1 },
      makeAssistantMessage({ content: [{ type: "text", text: "reply" }] }),
      {
        role: "user",
        content: [
          { type: "text", text: "second" },
          { type: "text", text: "last" },
        ],
        timestamp: 3,
      },
    ]);

    expect(converted[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "first" }],
    });
    expect(converted[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "second" },
        { type: "text", text: "last", cache_control: { type: "ephemeral" } },
      ],
    });
  });

  test("retains signed Anthropic thinking during replay", async () => {
    const converted = await convertMessages([
      makeAssistantMessage({
        content: [
          { type: "thinking", thinking: "reasoning", signature: "signed" },
          { type: "text", text: "answer" },
        ],
      }),
    ]);

    expect(converted).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reasoning", signature: "signed" },
          { type: "text", text: "answer" },
        ],
      },
    ]);
  });

  test("omits all foreign provider-native web replay blocks", async () => {
    const converted = await convertMessages([
      makeAssistantMessage({
        content: [
          {
            type: "provider_tool_use",
            id: "tool_1",
            provider: "openai",
            name: "web_search",
            input: {},
          },
          {
            type: "web_search_result",
            toolUseId: "tool_1",
            provider: "openai",
            results: [],
          },
          {
            type: "web_fetch_result",
            toolUseId: "tool_2",
            provider: "openai",
            url: "https://example.com",
          },
          { type: "text", text: "kept" },
        ],
      }),
    ]);

    expect(converted).toEqual([{ role: "assistant", content: [{ type: "text", text: "kept" }] }]);
  });

  test("replays Anthropic provider-native web blocks as native server tool blocks", async () => {
    const toolSearchBlocks: NonNullable<AssistantMessage["providerState"]>["toolSearchBlocks"] = [
      {
        index: 2,
        block: {
          type: "server_tool_use",
          id: "search_1",
          name: "tool_search_tool_bm25",
          input: { query: "read" },
          caller: { type: "direct" },
        },
      },
      {
        index: 2,
        block: {
          type: "tool_search_tool_result",
          tool_use_id: "search_1",
          content: {
            type: "tool_search_tool_search_result",
            tool_references: [{ type: "tool_reference", tool_name: "read" }],
          },
        },
      },
      {
        index: 2,
        block: { type: "server_tool_use", id: "search_2", name: "tool_search_tool_regex", input: { pattern: "[" } },
      },
      {
        index: 2,
        block: {
          type: "tool_search_tool_result",
          tool_use_id: "search_2",
          content: {
            type: "tool_search_tool_result_error",
            error_code: "invalid_tool_input",
            error_message: "Invalid pattern",
          },
        },
      },
    ];
    const history: Message[] = [
      AssistantMessageSchema.parse({
        role: "assistant",
        content: [
          {
            type: "provider_tool_use",
            id: "ws_1",
            provider: "anthropic",
            name: "web_search",
            input: { query: "diligent" },
          },
          {
            type: "web_search_result",
            toolUseId: "ws_1",
            provider: "anthropic",
            results: [
              {
                url: "https://example.com",
                title: "Example",
                pageAge: "1 day",
                encryptedContent: "enc1",
              },
            ],
          },
          {
            type: "provider_tool_use",
            id: "wf_1",
            provider: "anthropic",
            name: "web_fetch",
            input: { url: "https://example.com/page" },
          },
          {
            type: "web_fetch_result",
            toolUseId: "wf_1",
            provider: "anthropic",
            url: "https://example.com/page",
            document: {
              mimeType: "text/plain",
              text: "Page body",
              title: "Fetched Page",
              citationsEnabled: true,
            },
            retrievedAt: "2026-04-06T00:00:00Z",
          },
        ],
        providerState: { provider: "anthropic", toolSearchBlocks },
        model: TEST_MODEL,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        stopReason: "end_turn",
        timestamp: 1,
      }),
      {
        role: "tool_result",
        toolCallId: "tc_1",
        toolName: "test_tool",
        output: "ok",
        isError: false,
        timestamp: 2,
      },
    ];
    const converted = await convertMessages(history, undefined, undefined, [
      { name: "read", input_schema: { type: "object" } },
    ]);
    const revoked = await convertMessages(history, undefined, undefined, []);
    expect(JSON.stringify(revoked)).not.toContain('"tool_name":"read"');
    expect(JSON.stringify(revoked)).toContain('"tool_references":[]');

    expect(converted[0]).toEqual({
      role: "assistant",
      content: [
        {
          type: "server_tool_use",
          id: "ws_1",
          name: "web_search",
          input: { query: "diligent" },
        },
        {
          type: "web_search_tool_result",
          tool_use_id: "ws_1",
          caller: { type: "direct" },
          content: [
            {
              type: "web_search_result",
              url: "https://example.com",
              title: "Example",
              encrypted_content: "enc1",
              page_age: "1 day",
            },
          ],
        },
        ...toolSearchBlocks.map((entry) => entry.block),
        {
          type: "server_tool_use",
          id: "wf_1",
          name: "web_fetch",
          input: { url: "https://example.com/page" },
        },
        {
          type: "web_fetch_tool_result",
          tool_use_id: "wf_1",
          caller: { type: "direct" },
          content: {
            type: "web_fetch_result",
            url: "https://example.com/page",
            retrieved_at: "2026-04-06T00:00:00Z",
            content: {
              type: "document",
              source: {
                type: "text",
                media_type: "text/plain",
                data: "Page body",
              },
              title: "Fetched Page",
              citations: { enabled: true },
            },
          },
        },
      ],
    });
    expect(converted[1]?.role).toBe("user");
  });

  test("omits non-Anthropic provider-native blocks during Anthropic replay", async () => {
    const converted = await convertMessages([
      {
        role: "assistant",
        content: [
          {
            type: "provider_tool_use",
            id: "ws_1",
            provider: "openai",
            name: "web_search",
            input: { query: "x" },
          },
          { type: "text", text: "done" },
        ],
        model: TEST_MODEL,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        stopReason: "end_turn",
        timestamp: 1,
      },
    ]);

    expect(converted).toEqual([{ role: "assistant", content: [{ type: "text", text: "done" }] }]);
  });

  test("omits assistant thinking blocks without a signature from another provider", async () => {
    const converted = await convertMessages([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reasoning from another provider" },
          { type: "text", text: "done" },
        ],
        model: TEST_MODEL,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        stopReason: "end_turn",
        timestamp: 1,
      },
    ]);

    expect(converted).toEqual([{ role: "assistant", content: [{ type: "text", text: "done" }] }]);
  });

  describe("Anthropic web search calls without a result", () => {
    test("drops a paused call once a later user turn ends the assistant turn", async () => {
      const converted = await convertMessages([
        { role: "user", content: "find the release date", timestamp: 1 },
        makeAssistantMessage({
          content: [{ type: "text", text: "Searching." }, anthropicWebSearchCall("srvtoolu_paused")],
        }),
        { role: "user", content: "any update?", timestamp: 3 },
      ]);

      expect(converted).toEqual([
        { role: "user", content: [{ type: "text", text: "find the release date" }] },
        { role: "assistant", content: [{ type: "text", text: "Searching." }] },
        { role: "user", content: [{ type: "text", text: "any update?", cache_control: { type: "ephemeral" } }] },
      ]);
    });

    test("omits an assistant message left with only thinking after dropping the call", async () => {
      const converted = await convertMessages([
        { role: "user", content: "first", timestamp: 1 },
        makeAssistantMessage({
          content: [{ type: "thinking", thinking: "plan", signature: "sig" }, anthropicWebSearchCall("srvtoolu_cut")],
          stopReason: "max_tokens",
        }),
        { role: "user", content: "second", timestamp: 3 },
      ]);

      expect(converted).toEqual([
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "user", content: [{ type: "text", text: "second", cache_control: { type: "ephemeral" } }] },
      ]);
    });

    test("drops a deferred call once text follows the client tool results", async () => {
      const converted = await convertMessages([
        { role: "user", content: "check the docs and run tests", timestamp: 1 },
        makeAssistantMessage({
          content: [
            anthropicWebSearchCall("srvtoolu_deferred"),
            { type: "tool_call", id: "toolu_1", name: "bash", input: {} },
          ],
          stopReason: "tool_use",
        }),
        {
          role: "tool_result",
          toolCallId: "toolu_1",
          toolName: "bash",
          output: "[Aborted by user]",
          isError: true,
          timestamp: 3,
        },
        { role: "user", content: "try again", timestamp: 4 },
      ]);

      expect(converted[1]).toEqual({
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "bash", input: {} }],
      });
    });

    test("keeps a deferred call while client tool results are the trailing turn", async () => {
      const converted = await convertMessages([
        { role: "user", content: "check the docs and run tests", timestamp: 1 },
        makeAssistantMessage({
          content: [
            anthropicWebSearchCall("srvtoolu_deferred"),
            { type: "tool_call", id: "toolu_1", name: "bash", input: {} },
          ],
          stopReason: "tool_use",
        }),
        { role: "tool_result", toolCallId: "toolu_1", toolName: "bash", output: "ok", isError: false, timestamp: 3 },
      ]);

      expect(converted[1]?.content).toContainEqual({
        type: "server_tool_use",
        id: "srvtoolu_deferred",
        name: "web_search",
        input: { query: "diligent" },
      });
    });

    test("keeps a call whose empty result arrived in the following response", async () => {
      const converted = await convertMessages([
        { role: "user", content: "check the docs and run tests", timestamp: 1 },
        makeAssistantMessage({
          content: [
            anthropicWebSearchCall("srvtoolu_deferred"),
            { type: "tool_call", id: "toolu_1", name: "bash", input: {} },
          ],
          stopReason: "tool_use",
        }),
        { role: "tool_result", toolCallId: "toolu_1", toolName: "bash", output: "ok", isError: false, timestamp: 3 },
        makeAssistantMessage({
          content: [
            { type: "web_search_result", toolUseId: "srvtoolu_deferred", provider: "anthropic", results: [] },
            { type: "text", text: "Nothing relevant was found." },
          ],
        }),
        { role: "user", content: "thanks", timestamp: 5 },
      ]);

      expect(converted[1]?.content).toContainEqual({
        type: "server_tool_use",
        id: "srvtoolu_deferred",
        name: "web_search",
        input: { query: "diligent" },
      });
      expect(converted[3]?.content).toContainEqual({
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_deferred",
        caller: { type: "direct" },
        content: [],
      });
    });
  });

  test("replays Anthropic web search and fetch errors as native error results", async () => {
    const converted = await convertMessages([
      makeAssistantMessage({
        content: [
          anthropicWebSearchCall("ws_err"),
          {
            type: "web_search_result",
            toolUseId: "ws_err",
            provider: "anthropic",
            results: [{ url: "https://ignored.example", encryptedContent: "enc" }],
            error: { code: "max_uses_exceeded" },
          },
          {
            type: "provider_tool_use",
            id: "wf_err",
            provider: "anthropic",
            name: "web_fetch",
            input: { url: "https://example.com/blocked" },
          },
          {
            type: "web_fetch_result",
            toolUseId: "wf_err",
            provider: "anthropic",
            url: "https://example.com/blocked",
            retrievedAt: "2026-04-06T00:00:00Z",
            error: { code: "url_not_accessible" },
          },
        ] as ContentBlock[],
      }),
      { role: "user", content: "next", timestamp: 2 },
    ]);

    expect(converted[0]?.content).toEqual([
      { type: "server_tool_use", id: "ws_err", name: "web_search", input: { query: "diligent" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "ws_err",
        caller: { type: "direct" },
        content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
      },
      { type: "server_tool_use", id: "wf_err", name: "web_fetch", input: { url: "https://example.com/blocked" } },
      {
        type: "web_fetch_tool_result",
        tool_use_id: "wf_err",
        caller: { type: "direct" },
        content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" },
      },
    ]);
  });
});
