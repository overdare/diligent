// @summary Tests for provider-native compaction adapters (OpenAI/Anthropic)
import { afterEach, describe, expect, mock, test } from "bun:test";
import { toSerializableError } from "../../../src/agent/util/errors";
import { compact } from "../../../src/llm/compaction";
import { resolveModel } from "../../../src/llm/models";
import { createAnthropicNativeCompaction } from "../../../src/llm/provider/anthropic";
import { createOpenAINativeCompaction } from "../../../src/llm/provider/openai";
import { buildResponsesRequestBody, toResponseInputItems } from "../../../src/llm/provider/openai/responses";
import { describeCompactionPayload, extractOpenAICompactionState } from "../../../src/llm/provider/openai/shared";
import type { Model } from "../../../src/llm/types";

const TEST_ANTHROPIC_MODEL_ID = "claude-sonnet-5";

const originalFetch = globalThis.fetch;

function currentCompactionPayload(encryptedContent = "ENCRYPTED_COMPACTION_SUMMARY") {
  return { output: [{ type: "compaction", encrypted_content: encryptedContent }] };
}

function replacementHistoryPayload() {
  return {
    output: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Retained task context" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Compacted handoff" }],
      },
      { type: "compaction", encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY" },
    ],
  };
}

function responsesLiteReplacementHistoryPayload() {
  return {
    output: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Compacted task state" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Retained assistant state" }],
      },
      {
        type: "compaction_summary",
        id: "cmp_1",
        encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY",
      },
    ],
  };
}

const OPENAI_MODEL: Model = {
  modelId: "gpt-6.1-sol",
  provider: "openai",
  contextWindow: 200_000,
  maxOutputTokens: 16_000,
  supportsThinking: true,
};

const ANTHROPIC_MODEL: Model = {
  modelId: TEST_ANTHROPIC_MODEL_ID,
  provider: "anthropic",
  contextWindow: 300_000,
  maxOutputTokens: 16_000,
  supportsThinking: true,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("native compaction adapters", () => {
  test.each(["gpt-6.2-astra", "gpt-6.2-sol"])(
    "compacts %s with reusable instructions before retained history",
    async (modelId) => {
      let capturedBody: Record<string, unknown> = {};
      globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(currentCompactionPayload()));
      }) as unknown as typeof fetch;
      const result = await createOpenAINativeCompaction("test-key")({
        model: resolveModel({ provider: "openai", modelId }),
        systemPrompt: [{ label: "base", content: "Reusable instructions" }],
        messages: [{ role: "user", content: "Continue", timestamp: 0 }],
        compactionSummary: { type: "compaction", encrypted_content: "prior" },
      });
      expect(result.status).toBe("ok");
      expect(capturedBody).toEqual({
        model: modelId,
        input: [
          { type: "message", role: "developer", content: [{ type: "input_text", text: "Reusable instructions" }] },
          { type: "compaction", encrypted_content: "prior" },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
        ],
      });
    },
  );

  test("OpenAI adapter posts to /responses/compact with auth header", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify(currentCompactionPayload()), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const compact = createOpenAINativeCompaction("sk-openai", "https://api.openai.com/v1");
    const result = await compact({
      model: OPENAI_MODEL,
      systemPrompt: [{ label: "base", content: "You are helpful." }],
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });

    expect(capturedUrl).toBe("https://api.openai.com/v1/responses/compact");
    expect(capturedHeaders.Authorization).toBe("Bearer sk-openai");
    expect(capturedBody.model).toBe("gpt-6.1-sol");
    expect(capturedBody.instructions).toBe("You are helpful.");
    expect(capturedBody.input).toBeArray();
    expect(result.status).toBe("ok");
  });

  test("OpenAI adapter prepends prior compactionSummary to compact input", async () => {
    let capturedBody: Record<string, unknown> = {};
    const message = {
      role: "user" as const,
      content: "follow up",
      timestamp: Date.now(),
    };
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify(currentCompactionPayload()), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const compact = createOpenAINativeCompaction("sk-openai", "https://api.openai.com/v1");
    await compact({
      model: OPENAI_MODEL,
      systemPrompt: [{ label: "base", content: "You are helpful." }],
      messages: [message],
      compactionSummary: {
        type: "compaction",
        encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY",
      },
    });

    expect(capturedBody.input).toEqual(
      await toResponseInputItems({
        messages: [message],
        compactionSummary: {
          type: "compaction",
          encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY",
        },
      }),
    );
  });

  test("OpenAI adapter materializes local images with the injected loader", async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify(currentCompactionPayload()), { status: 200 });
    }) as unknown as typeof fetch;

    const compact = createOpenAINativeCompaction("sk-openai", "https://api.openai.com/v1");
    await compact({
      model: OPENAI_MODEL,
      systemPrompt: [],
      messages: [
        {
          role: "user",
          content: [{ type: "local_image", path: "image.png", mediaType: "image/png" }],
          timestamp: Date.now(),
        },
      ],
      localImageLoader: {
        load: async () => new TextEncoder().encode("image-bytes").buffer,
      },
    });

    expect(JSON.stringify(capturedBody.input)).toContain("data:image/png;base64,aW1hZ2UtYnl0ZXM=");
  });

  test("OpenAI adapter throws generic structured 400 errors with diagnostics", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "Unknown parameter: 'store'.",
              type: "invalid_request_error",
              param: "store",
              code: "unknown_parameter",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    ) as unknown as typeof fetch;

    const compact = createOpenAINativeCompaction("sk-openai", "https://api.openai.com/v1");
    const error = await compact({
      model: OPENAI_MODEL,
      systemPrompt: [{ label: "base", content: "You are helpful." }],
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("OpenAI native compaction failed (400)");
    expect((error as Error).message).toContain("unknown_parameter");
    expect((error as Error).message).toContain("Unknown parameter: 'store'.");
    expect(toSerializableError(error).code).toBe("unknown_parameter");
  });

  test("OpenAI adapter throws an unstructured 400 instead of masking it as unsupported", async () => {
    globalThis.fetch = mock(
      async () => new Response("malformed compact request", { status: 400 }),
    ) as unknown as typeof fetch;

    await expect(
      createOpenAINativeCompaction("sk-openai")({
        model: OPENAI_MODEL,
        systemPrompt: [],
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      }),
    ).rejects.toThrow("OpenAI native compaction failed (400) body=malformed compact request");
  });

  test.each([404, 405])("OpenAI adapter marks HTTP %d as unsupported", async (status) => {
    globalThis.fetch = mock(async () => new Response("not supported", { status })) as unknown as typeof fetch;

    const result = await createOpenAINativeCompaction("sk-openai")({
      model: OPENAI_MODEL,
      systemPrompt: [],
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
    });

    expect(result).toEqual({ status: "unsupported", reason: `status_${status} body=not supported` });
  });

  test("compaction payload descriptor reports structured compaction items", () => {
    const payload = {
      output: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
        {
          type: "compaction",
          encrypted_content: "encrypted",
        },
      ],
    };

    expect(describeCompactionPayload(payload)).toContain("structured_compaction_items=1");
  });

  test("compaction payload descriptor recognizes Responses Lite compaction summaries", () => {
    expect(describeCompactionPayload(responsesLiteReplacementHistoryPayload())).toContain(
      "structured_compaction_items=1",
    );
  });

  test("extracts the complete replacement history instead of dropping retained messages", () => {
    const payload = replacementHistoryPayload();

    expect(extractOpenAICompactionState(payload)).toEqual({
      type: "diligent_openai_compaction_state",
      items: payload.output,
    });
  });

  test("accepts a Responses Lite replacement history with compaction_summary", () => {
    const payload = responsesLiteReplacementHistoryPayload();

    expect(extractOpenAICompactionState(payload)).toEqual({
      type: "diligent_openai_compaction_state",
      items: payload.output,
    });
  });

  test("prunes echoed instruction, reasoning, and tool items from the replacement history", () => {
    // The compact endpoint returns a full replacement transcript; its bulk is items whose content
    // is already distilled into the compaction item (tool calls/outputs, reasoning) or re-sent
    // fresh on every request (instruction content). Persisting them made the compacted state
    // nearly as large as the original history (QA-10459).
    const userMessage = { type: "message", role: "user", content: [{ type: "input_text", text: "real ask" }] };
    const assistantMessage = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "real answer" }],
    };
    const compactionItem = { type: "compaction", encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY" };
    const payload = {
      output: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "echoed instructions" }] },
        userMessage,
        { type: "reasoning", id: "rs_1", encrypted_content: "REASONING_BLOB" },
        { type: "function_call", call_id: "fc_1", name: "bash", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_1", output: "x".repeat(10_000) },
        assistantMessage,
        compactionItem,
      ],
    };

    expect(extractOpenAICompactionState(payload)).toEqual({
      type: "diligent_openai_compaction_state",
      items: [userMessage, assistantMessage, compactionItem],
    });
  });

  test("returns undefined when pruning leaves no usable items", () => {
    const payload = {
      output: [
        { type: "reasoning", id: "rs_1", encrypted_content: "REASONING_BLOB" },
        { type: "function_call", call_id: "fc_1", name: "bash", arguments: "{}" },
      ],
    };

    expect(extractOpenAICompactionState(payload)).toBeUndefined();
  });

  test("rejects unobserved plaintext aliases with concise shape diagnostics", async () => {
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify({ summary: "unproven plaintext alias" }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await createOpenAINativeCompaction("sk-openai")({
      model: OPENAI_MODEL,
      systemPrompt: [],
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
    });

    expect(result).toEqual({
      status: "unsupported",
      reason: "missing_summary payload_keys=summary output_items=0 output_shape=none structured_compaction_items=0",
    });
  });

  test("OpenAI adapter returns the complete compacted replacement history", async () => {
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify(replacementHistoryPayload()), { status: 200 }),
    ) as unknown as typeof fetch;

    const compact = createOpenAINativeCompaction("sk-openai", "https://api.openai.com/v1");
    const result = await compact({
      model: OPENAI_MODEL,
      systemPrompt: [{ label: "base", content: "You are helpful." }],
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.compactionSummary).toEqual({
        type: "diligent_openai_compaction_state",
        items: replacementHistoryPayload().output,
      });
    }
  });

  test("request body prepends compaction summary before converted follow-up messages", async () => {
    const body = await buildResponsesRequestBody({
      model: "gpt-6.1-sol",
      messages: [{ role: "user", content: "follow up", timestamp: Date.now() }],
      compactionSummary: {
        type: "compaction",
        encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY",
      },
    });

    expect(body.input).toEqual([
      { type: "compaction", encrypted_content: "ENCRYPTED_COMPACTION_SUMMARY" },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "follow up" }],
      },
    ]);
  });

  test("request body expands replacement history before converted follow-up messages", async () => {
    const replacementHistory = replacementHistoryPayload().output;
    const body = await buildResponsesRequestBody({
      model: "gpt-6.1-sol",
      messages: [{ role: "user", content: "follow up", timestamp: Date.now() }],
      compactionSummary: {
        type: "diligent_openai_compaction_state",
        items: replacementHistory,
      },
    });

    expect(body.input).toEqual([
      ...replacementHistory,
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "follow up" }],
      },
    ]);
  });

  test("Anthropic adapter marks 404 as unsupported", async () => {
    globalThis.fetch = mock(async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;

    const adapter = createAnthropicNativeCompaction("sk-ant");
    const result = await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });

    expect(result.status).toBe("unsupported");
  });

  test.each([400, 422])(
    "Anthropic input-specific HTTP %d failures do not disable future compaction",
    async (status) => {
      let calls = 0;
      globalThis.fetch = mock(async () => {
        calls += 1;
        if (calls === 1)
          return Response.json(
            { error: { type: "invalid_request_error", message: "Tool references in compaction are not supported" } },
            { status },
          );
        return Response.json({ content: [{ type: "compaction", content: "summary" }] });
      }) as unknown as typeof fetch;
      const input = {
        model: ANTHROPIC_MODEL,
        systemPrompt: [],
        messages: [{ role: "user" as const, content: "hello", timestamp: 1 }],
        config: { reservePercent: 16 },
        llmCompactionFn: createAnthropicNativeCompaction("sk-ant"),
      };

      await expect(compact(input)).rejects.toThrow(`Anthropic native compaction failed (${status})`);
      expect(await compact(input)).toMatchObject({ mode: "native", displaySummary: "summary" });
      expect(calls).toBe(2);
    },
  );

  test.each(["This model does not support compaction", "Unsupported beta header: compact-2026-01-12"])(
    "Anthropic adapter retains unsupported capability detection for %s",
    async (message) => {
      globalThis.fetch = mock(async () =>
        Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 }),
      ) as unknown as typeof fetch;
      const result = await createAnthropicNativeCompaction("sk-ant")({
        model: ANTHROPIC_MODEL,
        systemPrompt: [],
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      });
      expect(result).toMatchObject({ status: "unsupported", reason: expect.stringContaining(message) });
    },
  );

  test.each(["end_turn", "tool_use", "max_tokens"])(
    "Anthropic %s without compaction does not disable a later attempt",
    async (stopReason) => {
      let calls = 0;
      globalThis.fetch = mock(async () => {
        calls += 1;
        if (calls === 1) {
          return Response.json({ content: [{ type: "text", text: "not compacted" }], stop_reason: stopReason });
        }
        return Response.json({ content: [{ type: "compaction", content: "summary" }], stop_reason: "compaction" });
      }) as unknown as typeof fetch;
      const input = {
        model: ANTHROPIC_MODEL,
        systemPrompt: [],
        messages: [{ role: "user" as const, content: "hello", timestamp: 1 }],
        compactionSummary: { type: "compaction", content: "prior checkpoint" },
        config: { reservePercent: 16 },
        llmCompactionFn: createAnthropicNativeCompaction("sk-ant"),
      };

      await expect(compact(input)).rejects.toThrow(
        "Local summarization cannot preserve existing native compaction state.",
      );
      expect(
        await compact({ ...input, messages: [{ role: "user", content: "x".repeat(200_000), timestamp: 2 }] }),
      ).toMatchObject({ mode: "native", displaySummary: "summary" });
      expect(calls).toBe(2);
    },
  );

  test("Anthropic compaction sends matching hosted-search definitions for replayed tool references", async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      return Response.json({ content: [{ type: "compaction", content: "summary" }] });
    }) as unknown as typeof fetch;
    const adapter = createAnthropicNativeCompaction("sk-ant");
    await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      tools: [
        { kind: "function", name: "read", description: "Read", inputSchema: { type: "object" }, deferLoading: true },
      ],
      messages: [
        { role: "user", content: "find read", timestamp: 1 },
        {
          role: "assistant",
          content: [],
          model: ANTHROPIC_MODEL,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: "end_turn",
          timestamp: 2,
          providerState: {
            provider: "anthropic",
            toolSearchBlocks: [
              {
                index: 0,
                block: {
                  type: "server_tool_use",
                  id: "search_1",
                  name: "tool_search_tool_bm25",
                  input: { query: "read" },
                },
              },
              {
                index: 0,
                block: {
                  type: "tool_search_tool_result",
                  tool_use_id: "search_1",
                  content: {
                    type: "tool_search_tool_search_result",
                    tool_references: [{ type: "tool_reference", tool_name: "read" }],
                  },
                },
              },
            ],
          },
        },
        { role: "user", content: "continue", timestamp: 3 },
      ],
    });

    expect(capturedBody.tool_choice).toEqual({ type: "none" });
    expect(capturedBody.tools).toEqual([
      { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" },
      { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
      { name: "read", description: "Read", input_schema: { type: "object" }, defer_loading: true },
    ]);
    expect(JSON.stringify(capturedBody.messages)).toContain('"tool_name":"read"');
  });

  test("Anthropic adapter retries inline when Messages rejects file image sources", async () => {
    const messageImageSources: string[] = [];
    let uploads = 0;
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url instanceof Request ? url.url : url).includes("/v1/files")) {
        uploads += 1;
        return Response.json({ id: `file_${uploads}`, type: "file" });
      }
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: Array<{ source?: { type: string } }> }>;
      };
      const sourceType = body.messages[0]?.content.find((block) => block.source)?.source?.type ?? "none";
      messageImageSources.push(sourceType);
      if (sourceType === "file") {
        return Response.json(
          { error: { type: "invalid_request_error", message: "file source not supported" } },
          { status: 400 },
        );
      }
      return Response.json({ content: [{ type: "compaction", content: "summary" }], stop_reason: "compaction" });
    }) as unknown as typeof fetch;
    const imageMessage = (data: string) => ({
      role: "user" as const,
      content: [
        { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } },
      ],
      timestamp: 1,
    });

    const adapter = createAnthropicNativeCompaction("sk-ant-compaction-rejects-files", "https://api.anthropic.com");
    const first = await adapter({ model: ANTHROPIC_MODEL, systemPrompt: [], messages: [imageMessage("Zmlyc3Q=")] });
    const second = await adapter({ model: ANTHROPIC_MODEL, systemPrompt: [], messages: [imageMessage("c2Vjb25k")] });

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(messageImageSources).toEqual(["file", "base64", "base64"]);
    expect(uploads).toBe(1);
  });

  test("Anthropic adapter trims trailing assistant turns before native compaction request", async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "msg_1",
          stop_reason: "compaction",
          content: [{ type: "compaction", content: "opaque compacted context" }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const adapter = createAnthropicNativeCompaction("sk-ant", "https://api.anthropic.com");
    const result = await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      messages: [
        {
          role: "user",
          content: "x".repeat(50_000 * 4),
          timestamp: Date.now(),
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "assistant reply" }],
          model: ANTHROPIC_MODEL,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          stopReason: "end_turn",
          timestamp: Date.now(),
        },
      ],
    });

    expect(result.status).toBe("ok");
    expect(capturedBody.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "x".repeat(50_000 * 4),
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  test("Anthropic adapter sends an empty native-compaction conversation when no user message exists", async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "msg_1",
          stop_reason: "compaction",
          content: [{ type: "compaction", content: "opaque compacted context" }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const adapter = createAnthropicNativeCompaction("sk-ant", "https://api.anthropic.com");
    await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "assistant-only history" }],
          model: ANTHROPIC_MODEL,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          stopReason: "end_turn",
          timestamp: Date.now(),
        },
      ],
    });

    expect(capturedBody.messages).toEqual([]);
  });

  test("Anthropic adapter posts to /messages with beta compaction header and context_management", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "msg_1",
          stop_reason: "compaction",
          content: [{ type: "compaction", content: "opaque compacted context" }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const adapter = createAnthropicNativeCompaction("sk-ant", "https://api.anthropic.com");
    const result = await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [{ label: "base", content: "You are helpful." }],
      messages: [
        {
          role: "user",
          content: "x".repeat(50_000 * 4),
          timestamp: Date.now(),
        },
      ],
    });

    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe("sk-ant");
    expect(capturedHeaders["anthropic-version"]).toBe("2026-10-21");
    expect(capturedHeaders["anthropic-beta"]).toBe("compact-2026-01-12");
    expect(capturedBody.model).toBe(TEST_ANTHROPIC_MODEL_ID);
    expect(capturedBody.max_tokens).toBe(4096);
    expect(capturedBody.context_management).toEqual({
      edits: [
        {
          type: "compact_20260112",
          trigger: { type: "input_tokens", value: 50_000 },
          pause_after_compaction: true,
        },
      ],
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.summary).toBe("opaque compacted context");
      expect(result.compactionSummary).toEqual({
        type: "compaction",
        content: "opaque compacted context",
      });
    }
  });

  test("Anthropic adapter prepends prior compactionSummary to native compaction request", async () => {
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "msg_1",
          stop_reason: "compaction",
          content: [{ type: "compaction", content: "new compacted context" }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const adapter = createAnthropicNativeCompaction("sk-ant", "https://api.anthropic.com");
    await adapter({
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      messages: [{ role: "user", content: "follow-up", timestamp: Date.now() }],
      compactionSummary: {
        type: "compaction",
        content: "prior compacted context",
      },
    });

    const messages = capturedBody.messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "prior compacted context" }],
    });
    expect(messages[1]).toMatchObject({ role: "user" });
  });

  test("Anthropic message conversion reuses provider compactionSummary for follow-up requests", async () => {
    const { convertMessages } = await import("../../../src/llm/provider/anthropic");

    const converted = await convertMessages([{ role: "user", content: "follow-up", timestamp: Date.now() }], {
      type: "compaction",
      content: "opaque compacted context",
    });

    expect(converted).toHaveLength(2);
    expect(converted[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "opaque compacted context" }],
    });
    expect(converted[1]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "follow-up" }],
    });
  });

  test("Anthropic adapter throws non-unsupported failures with and without an error body", async () => {
    const request = {
      model: ANTHROPIC_MODEL,
      systemPrompt: [],
      messages: [{ role: "user" as const, content: "hello", timestamp: 1 }],
    };
    globalThis.fetch = mock(
      async () => new Response("overloaded upstream", { status: 503 }),
    ) as unknown as typeof fetch;
    const withBody = await createAnthropicNativeCompaction("sk-ant")(request).catch((error: unknown) => error);
    expect((withBody as Error).message).toStartWith("Anthropic native compaction failed (503) ");
    expect((withBody as Error).message).toContain("overloaded upstream");

    globalThis.fetch = mock(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    const withoutBody = await createAnthropicNativeCompaction("sk-ant")(request).catch((error: unknown) => error);
    expect((withoutBody as Error).message).toBe("Anthropic native compaction failed (500)");
  });
});
