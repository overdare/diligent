// @summary Tests for OpenAI/ChatGPT client-executed tool_search wire serialization, SSE decoding, chaining, and agent loop

import { describe, expect, test } from "bun:test";
import { AssistantMessageSchema } from "@diligent/protocol";
import { z } from "zod";
import { Agent } from "../../../../src/agent";
import { EventStream } from "../../../../src/event-stream";
import { resolveModel } from "../../../../src/llm/models";
import {
  assistantMessageToResponseItems,
  buildResponsesRequestBody,
  buildTools,
  convertMessages,
  toResponsesLiteRequestBody,
} from "../../../../src/llm/provider/openai/responses";
import {
  createResponsesChainBaseline,
  planResponsesChainedInput,
} from "../../../../src/llm/provider/openai/responses-chain";
import { handleResponsesAPIEvents } from "../../../../src/llm/provider/openai/sse";
import {
  CLIENT_TOOL_SEARCH_NAME,
  type ProviderEvent,
  type ProviderResult,
  type StreamContext,
  type StreamFunction,
} from "../../../../src/llm/types";
import { toToolInputSchema } from "../../../../src/tool/input-schema";
import type { Tool } from "../../../../src/tool/types";
import type { AssistantMessage, Message, ToolResultMessage } from "../../../../src/types";

describe("OpenAI / ChatGPT client-executed tool_search", () => {
  test("buildTools and toResponsesLiteRequestBody preserve client-executed tool_search schema", () => {
    const built = buildTools([
      {
        kind: "function",
        name: "read",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        kind: "client_tool_search",
        name: CLIENT_TOOL_SEARCH_NAME,
        description: "Search deferred tools",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    ]);

    expect(built).toEqual([
      {
        type: "function",
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        type: "tool_search",
        execution: "client",
        description: "Search deferred tools",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    ]);

    const lite = toResponsesLiteRequestBody({
      model: "gpt-6.1-sol",
      instructions: "Sys",
      tools: built,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }],
    });
    expect(lite.tools).toBeUndefined();
    const firstItem = (lite.input as Array<Record<string, unknown>>)[0];
    expect(firstItem).toEqual({
      type: "additional_tools",
      role: "developer",
      tools: built,
    });
  });

  test("handleResponsesAPIEvents decodes client tool_search_call and ignores server-executed search calls", async () => {
    const model = resolveModel({ provider: "chatgpt", modelId: "gpt-6.1-sol" });
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return { message: event.message };
        throw (event as { type: "error"; error: Error }).error;
      },
    );

    async function* fakeEvents() {
      yield {
        type: "response.output_item.added",
        item: { type: "tool_search_call", id: "tsc_srv", call_id: "call_srv", execution: "server" },
      };
      yield {
        type: "response.output_item.done",
        item: {
          type: "tool_search_call",
          id: "tsc_srv",
          call_id: "call_srv",
          execution: "server",
          arguments: { query: "ignored" },
        },
      };
      yield {
        type: "response.output_item.added",
        item: { type: "tool_search_call", id: "tsc_cli", call_id: "call_cli", execution: "client" },
      };
      yield {
        type: "response.output_item.done",
        item: {
          type: "tool_search_call",
          id: "tsc_cli",
          call_id: "call_cli",
          execution: "client",
          arguments: { query: "vfx", limit: 3 },
        },
      };
      yield {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "plugin", name: CLIENT_TOOL_SEARCH_NAME, arguments: '{"query":"vfx"}' },
      };
      yield {
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 100, output_tokens: 12 } },
      };
    }

    await handleResponsesAPIEvents(fakeEvents(), stream, model);
    const result = await stream.result();
    expect(result.message.content).toEqual([
      {
        type: "tool_call",
        id: "call_cli",
        responsesItemType: "tool_search_call",
        name: CLIENT_TOOL_SEARCH_NAME,
        input: { query: "vfx", limit: 3 },
      },
      {
        type: "tool_call",
        responsesItemType: "function_call",
        id: "plugin",
        name: CLIENT_TOOL_SEARCH_NAME,
        input: { query: "vfx" },
      },
    ]);
    const saved = AssistantMessageSchema.parse(JSON.parse(JSON.stringify(result.message)));
    const output = "Loaded 1 tool(s): plugin text";
    const replay = await convertMessages([
      saved,
      {
        role: "tool_result",
        toolCallId: "plugin",
        toolName: CLIENT_TOOL_SEARCH_NAME,
        output,
        isError: false,
        timestamp: 1,
      },
    ]);
    expect(replay).toContainEqual({ type: "function_call_output", call_id: "plugin", output });
  });

  test("convertMessages, assistantMessageToResponseItems, and responses-chain round-trip tool_search_call and tool_search_output", async () => {
    const assistantMsg: AssistantMessage = {
      role: "assistant",
      model: { provider: "chatgpt", modelId: "gpt-6.1-sol" },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: "tool_use",
      timestamp: 1,
      content: [
        {
          type: "tool_call",
          id: "call_ts_1",
          name: CLIENT_TOOL_SEARCH_NAME,
          input: { query: "vfx" },
        },
      ],
    };

    const messages: Message[] = [
      { role: "user", content: "Create VFX", timestamp: 0 },
      assistantMsg,
      {
        role: "tool_result",
        toolCallId: "call_ts_1",
        toolName: CLIENT_TOOL_SEARCH_NAME,
        output: "Loaded 1 tool(s): vfx_create",
        loadedTools: [
          {
            kind: "function",
            name: "vfx_create",
            description: "Create VFX",
            inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
          },
        ],
        isError: false,
        timestamp: 2,
      },
    ];

    const items = await convertMessages(messages, "auto", undefined, "chatgpt");
    expect(items).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Create VFX" }] },
      {
        type: "tool_search_call",
        call_id: "call_ts_1",
        execution: "client",
        arguments: { query: "vfx" },
      },
      {
        type: "tool_search_output",
        call_id: "call_ts_1",
        status: "completed",
        execution: "client",
        tools: [
          {
            type: "function",
            name: "vfx_create",
            description: "Create VFX",
            strict: null,
            parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
          },
        ],
      },
    ] as unknown as typeof items);

    // Chaining baseline check across Turn 1 -> Turn 2
    const turn1Req = toResponsesLiteRequestBody(
      await buildResponsesRequestBody({
        model: "gpt-6.1-sol",
        messages: [messages[0]!],
        systemInstructions: "Sys",
        store: false,
        provider: "chatgpt",
      }),
    );
    const baseline = createResponsesChainBaseline(
      turn1Req,
      "resp_1",
      assistantMessageToResponseItems(assistantMsg, "chatgpt"),
    );
    const turn2Req = toResponsesLiteRequestBody(
      await buildResponsesRequestBody({
        model: "gpt-6.1-sol",
        messages,
        systemInstructions: "Sys",
        store: false,
        provider: "chatgpt",
      }),
    );
    const chained = planResponsesChainedInput(baseline, turn2Req);
    expect(chained).toBeDefined();
    expect(chained?.previousResponseId).toBe("resp_1");
    expect(chained?.input).toHaveLength(1);
    expect((chained?.input[0] as Record<string, unknown> | undefined)?.type).toBe("tool_search_output");
  });

  const emptyResults: (Pick<ToolResultMessage, "output" | "isError" | "loadedTools"> & { status: string })[] = [
    { output: "Search query must not be empty.", isError: true, loadedTools: [], status: "incomplete" },
    { output: "Invalid limit: expected a positive integer.", isError: true, status: "incomplete" },
    { output: "No matches. Retry with another keyword.", isError: false, loadedTools: [], status: "completed" },
    { output: "[Aborted by user]", isError: false, status: "incomplete" },
    { output: "Loaded 1 tool(s): old_tool", isError: false, status: "incomplete" },
  ];
  test.each(emptyResults)(
    "replays $output with a valid status and model-visible guidance",
    async ({ status, ...result }) => {
      const body = await buildResponsesRequestBody({
        model: "gpt-6.1-sol",
        systemInstructions: "",
        messages: [
          {
            role: "assistant",
            model: { provider: "openai", modelId: "gpt-6.1-sol" },
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
            stopReason: "tool_use",
            timestamp: 0,
            content: [{ type: "tool_call", id: "search", name: CLIENT_TOOL_SEARCH_NAME, input: { query: "tools" } }],
          },
          { role: "tool_result", toolName: CLIENT_TOOL_SEARCH_NAME, toolCallId: "search", timestamp: 1, ...result },
          { role: "user", content: "Continue", timestamp: 2 },
        ],
      });
      const items = body.input as unknown[];
      expect(items).toHaveLength(4);
      expect(items[0]).toMatchObject({ type: "tool_search_call", call_id: "search" });
      expect(items[1]).toEqual({
        type: "tool_search_output",
        execution: "client",
        call_id: "search",
        tools: [],
        status,
      });
      const guidance = result.isError || result.loadedTools ? result.output : "Retry";
      expect(items[2]).toMatchObject({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: expect.stringContaining(guidance) }],
      });
      expect(items[3]).toMatchObject({ role: "user", content: [{ type: "input_text", text: "Continue" }] });
    },
  );

  test("repairs an interrupted search before the next user message", async () => {
    const interrupted: Message[] = [
      { role: "user", content: "Search", timestamp: 0 },
      {
        role: "assistant",
        model: { provider: "chatgpt", modelId: "gpt-6.1-sol" },
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        stopReason: "aborted",
        timestamp: 1,
        content: [{ type: "tool_call", id: "call_orphan_ts", name: CLIENT_TOOL_SEARCH_NAME, input: { query: "x" } }],
      },
      { role: "user", content: "Continue", timestamp: 2 },
    ];
    const items = await convertMessages(interrupted, "auto", undefined, "chatgpt");
    expect(items[2]).toEqual({
      type: "tool_search_output",
      call_id: "call_orphan_ts",
      status: "incomplete",
      execution: "client",
      tools: [],
    });
    expect(items).toHaveLength(5);
    expect(items[3]).toMatchObject({
      type: "message",
      content: [{ type: "input_text", text: expect.stringContaining("Retry") }],
    });
    expect(items[4]).toMatchObject({ role: "user", content: [{ type: "input_text", text: "Continue" }] });
  });

  test.each(["chatgpt", "gemini"] as const)("loads deferred tools in the %s agent loop", async (provider) => {
    const model = resolveModel({ provider, modelId: provider === "gemini" ? "gemini-3.6-flash" : "gpt-6.1-sol" });
    const observedContexts: StreamContext[] = [];
    const deferredExecuted: unknown[] = [];

    const EagerParams = z.object({ q: z.string() });
    const eagerTool: Tool<typeof EagerParams> = {
      name: "eager_ping",
      description: "Ping",
      parameters: EagerParams,
      async execute(args) {
        return { output: `pong:${args.q}` };
      },
    };

    const DeferredParams = z.object({ target: z.string() });
    const deferredTool: Tool<typeof DeferredParams> = {
      name: "rare_vfx_tool",
      description: "Rare VFX builder",
      parameters: DeferredParams,
      exposure: "deferred",
      async execute(args) {
        deferredExecuted.push(args);
        return { output: `vfx_built:${args.target}` };
      },
    };

    const SearchParams = z.object({ query: z.string() });
    const searchTool: Tool<typeof SearchParams> = {
      name: CLIENT_TOOL_SEARCH_NAME,
      description: "Search deferred tools",
      parameters: SearchParams,
      modelExposure: {
        kind: "client_tool_search",
        name: CLIENT_TOOL_SEARCH_NAME,
        description: "Search deferred tools",
        parameters: toToolInputSchema({ parameters: SearchParams }),
      },
      async execute() {
        return {
          output: "Loaded rare_vfx_tool",
          loadedTools: [
            {
              kind: "function",
              name: deferredTool.name,
              description: deferredTool.description,
              inputSchema: toToolInputSchema(deferredTool),
            },
          ],
        };
      },
    };

    let turn = 0;
    const fakeStreamFn: StreamFunction = (_m, context) => {
      observedContexts.push(context);
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (e) => e.type === "done" || e.type === "error",
        (e) => {
          if (e.type === "done") return { message: e.message };
          throw (e as { type: "error"; error: Error }).error;
        },
      );
      turn += 1;
      let msg: AssistantMessage;
      if (turn === 1) {
        msg = {
          role: "assistant",
          model: { provider, modelId: model.modelId },
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: "tool_use",
          timestamp: Date.now(),
          content: [{ type: "tool_call", id: "ts_1", name: CLIENT_TOOL_SEARCH_NAME, input: { query: "vfx" } }],
        };
      } else if (turn === 2) {
        msg = {
          role: "assistant",
          model: { provider, modelId: model.modelId },
          usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 0 },
          stopReason: "tool_use",
          timestamp: Date.now(),
          content: [{ type: "tool_call", id: "fn_1", name: "rare_vfx_tool", input: { target: "Spark" } }],
        };
      } else {
        msg = {
          role: "assistant",
          model: { provider, modelId: model.modelId },
          usage: { inputTokens: 30, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 0 },
          stopReason: "end_turn",
          timestamp: Date.now(),
          content: [{ type: "text", text: "Done" }],
        };
      }

      queueMicrotask(() => {
        stream.push({ type: "start" });
        stream.push({ type: "done", stopReason: msg.stopReason, message: msg });
      });
      return stream;
    };

    const agent = new Agent(model, [{ label: "base", content: "Test" }], [eagerTool, searchTool, deferredTool], {
      llmMsgStreamFn: fakeStreamFn,
    });
    const history = await agent.prompt({
      role: "user",
      content: "Build Spark VFX",
      timestamp: Date.now(),
    });

    expect(observedContexts).toHaveLength(3);
    for (const [turnIndex, ctx] of observedContexts.entries()) {
      const expected = ["eager_ping", "tool_search"];
      if (provider === "gemini" && turnIndex > 0) expected.push("rare_vfx_tool");
      expect(ctx.tools.map((t) => ("name" in t ? t.name : "web"))).toEqual(expected);
    }

    // Turn 2 context carries the tool_result with loadedTools populated
    const tsResultMsg = observedContexts[1]!.messages.find((m) => m.role === "tool_result");
    expect(tsResultMsg?.role).toBe("tool_result");
    if (tsResultMsg?.role === "tool_result") {
      expect(tsResultMsg.loadedTools?.map((t) => t.name)).toEqual(["rare_vfx_tool"]);
    }

    // Turn 2 directly invoked deferred tool in registry
    expect(deferredExecuted).toEqual([{ target: "Spark" }]);
    expect(history.at(-1)?.role).toBe("assistant");
  });
});
