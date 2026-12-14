// @summary Contract tests for the Gemini AI SDK adapter
import { describe, expect, test } from "bun:test";
import { resolveModel } from "../../../src/llm/models";
import {
  buildGeminiProviderOptions,
  buildGeminiTools,
  classifyGeminiError,
  createGeminiStream,
  extractGeminiWebBlocks,
  handleGeminiProviderPart,
  resolveGeminiThinkingLevel,
} from "../../../src/llm/provider/gemini";
import type { Model, ToolDefinition } from "../../../src/llm/types";
import { ProviderErrorReason, ProviderErrorType } from "../../../src/llm/types";

type GeminiPart = Parameters<typeof handleGeminiProviderPart>[0];
type GeminiState = Parameters<typeof handleGeminiProviderPart>[1];

function geminiPart(part: Record<string, unknown>): GeminiPart {
  return part as unknown as GeminiPart;
}

describe("Gemini stream provider parts", () => {
  test("maps provider-executed google_search and url_context calls and ignores other tools", () => {
    const state: GeminiState = { blocksByKey: new Map(), sourceResults: new Map() };
    const call = { type: "tool-call", providerExecuted: true, input: { q: "x" } };
    expect(
      handleGeminiProviderPart(geminiPart({ ...call, toolCallId: "s1", toolName: "google_search" }), state),
    ).toEqual([{ type: "provider_tool_use", id: "s1", provider: "gemini", name: "web_search", input: { q: "x" } }]);
    expect(handleGeminiProviderPart(geminiPart({ ...call, toolCallId: "f1", toolName: "url_context" }), state)).toEqual(
      [{ type: "provider_tool_use", id: "f1", provider: "gemini", name: "web_fetch", input: { q: "x" } }],
    );
    expect(
      handleGeminiProviderPart(geminiPart({ ...call, toolCallId: "o1", toolName: "code_execution" }), state),
    ).toEqual([]);
    expect(
      handleGeminiProviderPart(
        geminiPart({ ...call, providerExecuted: false, toolCallId: "s2", toolName: "google_search" }),
        state,
      ),
    ).toEqual([]);
  });

  test("records url sources with a title only when present", () => {
    const state: GeminiState = { blocksByKey: new Map(), sourceResults: new Map() };
    const source = { type: "source", sourceType: "url" };
    handleGeminiProviderPart(geminiPart({ ...source, id: "a", url: "https://a.example", title: "A" }), state);
    handleGeminiProviderPart(geminiPart({ ...source, id: "b", url: "https://b.example", title: "" }), state);
    expect([...state.sourceResults.entries()]).toEqual([
      ["a", { url: "https://a.example", title: "A" }],
      ["b", { url: "https://b.example" }],
    ]);
    expect(Object.hasOwn(state.sourceResults.get("b") ?? {}, "title")).toBe(false);
  });
});

const model: Model = {
  modelId: "gemini-test",
  provider: "gemini",
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  supportsThinking: true,
};

describe("Gemini thinking", () => {
  test("maps Diligent effort to the latest Gemini thinking levels", () => {
    expect(resolveGeminiThinkingLevel(model, "low")).toBe("low");
    expect(resolveGeminiThinkingLevel(model, "medium")).toBe("medium");
    expect(resolveGeminiThinkingLevel(model, "high")).toBe("high");
    expect(resolveGeminiThinkingLevel(model, "xhigh")).toBe("high");
    expect(resolveGeminiThinkingLevel(model, "max")).toBe("high");
    expect(buildGeminiProviderOptions(model, { effort: "high" })).toEqual({
      google: { thinkingConfig: { thinkingLevel: "high", includeThoughts: true } },
    });
  });

  test.each(["gemini-4-hydrogen", "gemini-4-neon"])("sends xhigh in the %s streaming request", async (modelId) => {
    const selectedModel = resolveModel({ provider: "gemini", modelId });
    const originalFetch = globalThis.fetch;
    let request: { url: string; body: unknown } | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      request = { url: String(input), body: JSON.parse(String(init?.body)) };
      const event = {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      };
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const stream = createGeminiStream("test-key");
      const result = await stream(
        selectedModel,
        {
          systemPrompt: [],
          messages: [{ role: "user", content: "Hello", timestamp: 0 }],
          tools: [
            {
              kind: "function",
              name: "read_file",
              description: "Read a file",
              inputSchema: { type: "object", properties: {} },
            },
            { kind: "provider_builtin", capability: "web" },
          ],
        },
        { effort: "xhigh" },
      ).result();
      expect(request?.url).toContain(`/models/${modelId}:streamGenerateContent`);
      expect(request?.body).toMatchObject({
        generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } },
        tools: expect.arrayContaining([
          expect.objectContaining({ googleSearch: expect.anything() }),
          expect.objectContaining({
            functionDeclarations: expect.arrayContaining([expect.objectContaining({ name: "read_file" })]),
          }),
        ]),
      });
      expect(result.message.content).toEqual([{ type: "text", text: "ok" }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("omits thinking configuration when effort is unset or thinking is unsupported", () => {
    expect(resolveGeminiThinkingLevel(model, undefined)).toBeUndefined();
    expect(resolveGeminiThinkingLevel({ ...model, supportsThinking: false }, "high")).toBeUndefined();
    expect(buildGeminiProviderOptions(model, {})).toBeUndefined();
  });
});

describe("Gemini tools", () => {
  test("returns the signed parallel Neon tool calls and their results in order", async () => {
    const neon = resolveModel({ provider: "gemini", modelId: "gemini-4-neon" });
    const context = {
      systemPrompt: [],
      messages: [{ role: "user" as const, content: "Read both files", timestamp: 0 }],
      tools: [
        {
          kind: "function" as const,
          name: "read_file",
          description: "Read a file",
          inputSchema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
    };
    const firstCall = { functionCall: { id: "read-1", name: "read_file", args: { path: "a.txt" } } };
    const secondCall = { functionCall: { id: "read-2", name: "read_file", args: { path: "b.txt" } } };
    const signedCall = { ...firstCall, thoughtSignature: "dGVzdC1zaWduYXR1cmU=" };
    const requests: Array<{ contents: unknown[] }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      const parts = requests.length === 1 ? [signedCall, secondCall] : [{ text: "Read both files." }];
      const event = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const stream = createGeminiStream("test-key");
      const { message } = await stream(neon, context, {}).result();
      const toolResults = ["read-1", "read-2"].map((toolCallId) => ({
        role: "tool_result" as const,
        toolCallId,
        toolName: "read_file",
        output: `Contents for ${toolCallId}`,
        isError: false,
        timestamp: 1,
      }));
      const continued = await stream(
        neon,
        { ...context, messages: [...context.messages, message, ...toolResults] },
        {},
      ).result();

      expect(requests[1]?.contents).toEqual([
        { role: "user", parts: [{ text: "Read both files" }] },
        { role: "model", parts: [signedCall, secondCall] },
        {
          role: "user",
          parts: toolResults.map(({ toolCallId, toolName, output }) => ({
            functionResponse: expect.objectContaining({
              id: toolCallId,
              name: toolName,
              response: expect.objectContaining({ content: output }),
            }),
          })),
        },
      ]);
      expect(continued.message.content).toEqual([{ type: "text", text: "Read both files." }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("combines Diligent function tools with AI SDK Google web tools", () => {
    const tools: ToolDefinition[] = [
      {
        kind: "function",
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        kind: "client_tool_search",
        name: "tool_search",
        description: "Search tools",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
      { kind: "provider_builtin", capability: "web" },
    ];

    expect(Object.keys(buildGeminiTools(tools))).toEqual(["read_file", "tool_search", "google_search", "url_context"]);
  });

  test("folds a root union into one object schema even without native web tools", () => {
    const unionSchema = {
      type: "object" as const,
      description: "Pick a branch",
      anyOf: [
        {
          type: "object",
          properties: { kind: { type: "string", const: "a" }, a: { type: "string" } },
          required: ["kind", "a"],
        },
        {
          type: "object",
          properties: { kind: { type: "string", const: "b" }, b: { type: "number" } },
          required: ["kind", "b"],
        },
      ],
    };
    const result = buildGeminiTools([
      { kind: "function", name: "branchy", description: "Branchy tool", inputSchema: unionSchema },
    ]);
    const advertised = (result.branchy as { inputSchema: { jsonSchema: Record<string, unknown> } }).inputSchema
      .jsonSchema;

    expect(advertised.anyOf).toBeUndefined();
    expect(advertised.type).toBe("object");
    expect(advertised.description).toBe("Pick a branch");
    // Both branches stay visible as properties; only `kind` is required by every branch.
    expect(Object.keys(advertised.properties as Record<string, unknown>).sort()).toEqual(["a", "b", "kind"]);
    expect(advertised.required).toEqual(["kind"]);
  });

  test("leaves a union nested under properties alone", () => {
    const nestedUnionSchema = {
      type: "object" as const,
      properties: {
        value: {
          anyOf: [{ type: "string" }, { type: "number" }],
        },
      },
    };
    const result = buildGeminiTools([
      { kind: "function", name: "nested", description: "Nested union", inputSchema: nestedUnionSchema },
    ]);
    const advertised = (result.nested as { inputSchema: { jsonSchema: Record<string, unknown> } }).inputSchema
      .jsonSchema;

    expect(advertised).toEqual(nestedUnionSchema);
  });

  test("normalizes an oversized function schema when native web tools are present", () => {
    const oversizedSchema = {
      type: "object" as const,
      description: "x".repeat(40_000),
      properties: {
        value: {
          anyOf: [
            { type: "object", properties: { text: { type: "string" } } },
            { type: "object", properties: { count: { type: "number" } } },
          ],
        },
      },
    };
    const result = buildGeminiTools([
      { kind: "function", name: "complex_tool", description: "Complex tool", inputSchema: oversizedSchema },
      { kind: "provider_builtin", capability: "web" },
    ]);
    const advertisedSchema = (result.complex_tool as { inputSchema: { jsonSchema: Record<string, unknown> } })
      .inputSchema.jsonSchema;

    expect(advertisedSchema).not.toBe(oversizedSchema);
    expect(advertisedSchema).toMatchObject({
      properties: {
        value: {
          type: "object",
          properties: {
            text: { type: "string" },
            count: { type: "number" },
          },
        },
      },
    });
  });
});

describe("Gemini web metadata normalization", () => {
  test("normalizes AI SDK Google metadata into shared search and fetch blocks", () => {
    expect(
      extractGeminiWebBlocks({
        groundingMetadata: {
          webSearchQueries: ["diligent agent"],
          groundingChunks: [{ web: { uri: "https://example.com/a", title: "A" } }],
        },
        urlContextMetadata: {
          urlMetadata: [
            { retrievedUrl: "https://example.com/ok", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
            { retrievedUrl: "https://example.com/paywall", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_PAYWALL" },
          ],
        },
      }),
    ).toEqual([
      {
        type: "provider_tool_use",
        id: "gemini-web-search",
        provider: "gemini",
        name: "web_search",
        input: { queries: ["diligent agent"] },
      },
      {
        type: "web_search_result",
        toolUseId: "gemini-web-search",
        provider: "gemini",
        results: [{ url: "https://example.com/a", title: "A" }],
      },
      {
        type: "provider_tool_use",
        id: "gemini-web-fetch",
        provider: "gemini",
        name: "web_fetch",
        input: { urls: ["https://example.com/ok", "https://example.com/paywall"] },
      },
      {
        type: "web_fetch_result",
        toolUseId: "gemini-web-fetch",
        provider: "gemini",
        url: "https://example.com/ok",
      },
      {
        type: "web_fetch_result",
        toolUseId: "gemini-web-fetch",
        provider: "gemini",
        url: "https://example.com/paywall",
        error: { code: "URL_RETRIEVAL_STATUS_PAYWALL" },
      },
    ]);
  });
});

describe("Gemini error classification", () => {
  test("reads status, then code, with statusCode taking precedence", () => {
    expect(classifyGeminiError(Object.assign(new Error("slow"), { status: 429, code: 503 }))).toMatchObject({
      errorType: ProviderErrorType.RateLimit,
      statusCode: 429,
    });
    expect(classifyGeminiError(Object.assign(new Error("down"), { code: 503 }))).toMatchObject({
      errorType: ProviderErrorType.ServerError,
      statusCode: 503,
    });
    expect(classifyGeminiError(Object.assign(new Error("auth"), { statusCode: 401, status: 429 }))).toMatchObject({
      errorType: ProviderErrorType.Auth,
      statusCode: 401,
    });
  });

  test("recognizes AI SDK statusCode errors and context overflow", () => {
    expect(classifyGeminiError(Object.assign(new Error("bad credentials"), { statusCode: 403 }))).toMatchObject({
      errorType: ProviderErrorType.Auth,
      reason: ProviderErrorReason.CredentialsRejected,
      isRetryable: false,
    });
    expect(classifyGeminiError(Object.assign(new Error("unavailable"), { statusCode: 503 }))).toMatchObject({
      errorType: ProviderErrorType.ServerError,
      isRetryable: true,
    });
    expect(classifyGeminiError(new Error("input token count exceeds token limit"))).toMatchObject({
      errorType: ProviderErrorType.ContextOverflow,
      reason: ProviderErrorReason.ContextWindowExceeded,
      isRetryable: false,
    });
  });
});
