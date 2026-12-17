// @summary Tests for core agent loop execution and tool calling (via Agent.subscribe+prompt)
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Agent } from "../../src/agent/agent";
import { estimateTokens } from "../../src/agent/compaction";
import type { CoreAgentEvent } from "../../src/agent/types";
import { EventStream } from "../../src/event-stream";
import { NATIVE_COMPACTION_MIN_INPUT_TOKENS } from "../../src/llm/compaction";
import { convertMessages } from "../../src/llm/provider/anthropic/messages";
import type { NativeCompactFn, NativeCompactionInput } from "../../src/llm/provider/native-compaction";
import { toResponseInputItems } from "../../src/llm/provider/openai/responses";
import { createResponsesChainBaseline, planResponsesChainedInput } from "../../src/llm/provider/openai/responses-chain";
import type {
  Model,
  ProviderEvent,
  ProviderResult,
  StreamContext,
  StreamFunction,
  StreamOptions,
} from "../../src/llm/types";
import { ProviderError } from "../../src/llm/types";
import type { Tool } from "../../src/tool/types";
import type { AssistantMessage, Message } from "../../src/types";

const TEST_MODEL: Model = {
  modelId: "test-model",
  provider: "anthropic",
  contextWindow: 100_000,
  maxOutputTokens: 4096,
  supportsThinking: false,
};

function makeAssistant(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "end_turn",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    model: TEST_MODEL,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    stopReason,
    timestamp: Date.now(),
  };
}

function createMockStreamFunction(
  responses: AssistantMessage[],
): StreamFunction & { contexts: StreamContext[]; options: StreamOptions[] } {
  let callIndex = 0;
  const contexts: StreamContext[] = [];
  const options: StreamOptions[] = [];

  const fn: StreamFunction = (_model, context, streamOptions) => {
    contexts.push(context);
    options.push(streamOptions);
    const msg = responses[callIndex++];
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return { message: event.message };
        throw (event as { type: "error"; error: Error }).error;
      },
    );

    setTimeout(() => {
      stream.push({ type: "start" });
      for (const block of msg.content) {
        if (block.type === "text") {
          stream.push({ type: "text_delta", delta: block.text });
          stream.push({ type: "text_end", text: block.text });
        } else if (block.type === "tool_call") {
          stream.push({ type: "tool_call_start", id: block.id, name: block.name });
          stream.push({
            type: "tool_call_end",
            id: block.id,
            name: block.name,
            input: block.input,
          });
        }
      }
      stream.push({ type: "done", stopReason: msg.stopReason, message: msg });
    }, 0);

    return stream;
  };

  return Object.assign(fn, { contexts, options });
}

function pausedSearch(id: string): AssistantMessage {
  return {
    ...makeAssistant([]),
    providerState: {
      provider: "anthropic",
      paused: true,
      toolSearchBlocks: [
        { index: 0, block: { type: "server_tool_use", id, name: "tool_search_tool_bm25", input: { query: "echo" } } },
      ],
    },
  };
}

const echoTool: Tool = {
  name: "echo",
  description: "Echo a message",
  parameters: z.object({ message: z.string() }),
  async execute(args: { message: string }) {
    return { output: args.message };
  },
};

/** A read-only tool that supports parallel execution and records timing */
function createParallelTool(name: string, delayMs = 50): Tool & { calls: number[] } {
  const calls: number[] = [];
  return {
    name,
    description: `Parallel tool ${name}`,
    parameters: z.object({ query: z.string() }),
    supportParallel: true,
    async execute(args: { query: string }) {
      const start = Date.now();
      calls.push(start);
      await new Promise((r) => setTimeout(r, delayMs));
      return { output: `${name}:${args.query}` };
    },
    calls,
  };
}

function createParallelAbortTool(name: string): Tool {
  return {
    name,
    description: `Aborting parallel tool ${name}`,
    parameters: z.object({ query: z.string() }),
    supportParallel: true,
    async execute(args: { query: string }) {
      return { output: `${name}:${args.query}`, abortRequested: true };
    },
  };
}

/** A sequential tool (no supportParallel flag) */
const sequentialTool: Tool = {
  name: "seq_tool",
  description: "Sequential tool",
  parameters: z.object({ data: z.string() }),
  async execute(args: { data: string }) {
    return { output: `seq:${args.data}` };
  },
};

const invalidScopeStatus = {
  kind: "invalid_scope",
  code: "filesystem_root",
  path: "/",
  retryable: false,
  actionable: true,
};

const scopeErrorTool: Tool = {
  name: "scope_error",
  description: "Return a structured invalid-scope failure",
  parameters: z.object({ path: z.string() }),
  async execute() {
    return {
      output: "Error: refusing to search the filesystem root",
      metadata: {
        error: true,
        status: invalidScopeStatus,
      },
    };
  },
};

/** Helper: run agent with a single user message and collect events */
async function runAgent(
  agent: Agent,
  userMessage: Message,
  opts?: Parameters<Agent["prompt"]>[1],
): Promise<{ events: CoreAgentEvent[]; result: Message[] }> {
  const events: CoreAgentEvent[] = [];
  const unsub = agent.subscribe((e) => events.push(e));
  const result = await agent.prompt(userMessage, opts);
  unsub();
  return { events, result };
}

describe("Agent loop", () => {
  test.each(["handoff", "companion"])(
    "endTurn distinguishes a failed handoff from a recoverable companion failure: %s",
    async (failed) => {
      const stream = createMockStreamFunction([
        makeAssistant(
          [
            { type: "tool_call", id: "handoff", name: "handoff", input: {} },
            { type: "tool_call", id: "companion", name: "companion", input: {} },
          ],
          "tool_use",
        ),
        makeAssistant([{ type: "text", text: "Recover the failed handoff" }]),
      ]);
      const tools: Tool[] = ["handoff", "companion"].map((name) => ({
        name,
        description: name,
        parameters: z.object({}),
        execute: async () => ({ output: name, endTurn: name === "handoff", metadata: { error: name === failed } }),
      }));
      const agent = new Agent(TEST_MODEL, [], tools, { llmMsgStreamFn: stream });
      const { result, events } = await runAgent(agent, { role: "user", content: "Start", timestamp: Date.now() });
      expect(stream.contexts).toHaveLength(failed === "handoff" ? 2 : 1);
      expect(result.filter((message) => message.role === "tool_result")).toHaveLength(2);
      expect(events.find((event) => event.type === "tool_end" && event.toolName === failed)).toMatchObject({
        isError: true,
      });
    },
  );
  test.each([false, true])(
    "endTurn completes the entire tool batch without another sample (parallel=%s)",
    async (supportParallel) => {
      const calls: string[] = [];
      const stream = createMockStreamFunction([
        makeAssistant(
          [
            { type: "tool_call", id: "handoff", name: "handoff", input: {} },
            { type: "tool_call", id: "other", name: "other", input: {} },
          ],
          "tool_use",
        ),
        makeAssistant([{ type: "text", text: "Must not sample" }]),
      ]);
      const tools: Tool[] = ["handoff", "other"].map((name) => ({
        name,
        description: name,
        parameters: z.object({}),
        supportParallel,
        execute: async () => {
          calls.push(name);
          return { output: name, endTurn: name === "handoff" };
        },
      }));
      const agent = new Agent(TEST_MODEL, [], tools, { llmMsgStreamFn: stream });
      const { events, result } = await runAgent(agent, { role: "user", content: "Start", timestamp: Date.now() });
      expect(calls).toEqual(["handoff", "other"]);
      expect(stream.contexts).toHaveLength(1);
      expect(result.filter((message) => message.role === "tool_result")).toHaveLength(2);
      expect(events.find((event) => event.type === "agent_end")).toMatchObject({ stopReason: "completed" });
    },
  );
  test.each([false, true])(
    "shared tools receive the executing session in parallel=%s batches",
    async (supportParallel) => {
      const seen = new Map<string, string | undefined>();
      const tool: Tool = {
        name: "session_probe",
        description: "Report the executing session",
        parameters: z.object({}),
        supportParallel,
        async execute(_args, context) {
          await Promise.resolve();
          seen.set(context.toolCallId, context.sessionId);
          return { output: context.sessionId ?? "unattributed" };
        },
      };
      const agents = ["parent", "child"].map((sessionId) => {
        const streamFn = createMockStreamFunction([
          makeAssistant(
            [0, 1].map((index) => ({
              type: "tool_call" as const,
              id: `${sessionId}-${index}`,
              name: tool.name,
              input: {},
            })),
            "tool_use",
          ),
          makeAssistant([{ type: "text", text: "done" }]),
        ]);
        const agent = new Agent(TEST_MODEL, [], [tool], { llmMsgStreamFn: streamFn, sessionId: "initial" });
        agent.setSessionId(sessionId);
        return agent;
      });
      const results = await Promise.all(
        agents.map((agent) => runAgent(agent, { role: "user", content: "probe", timestamp: Date.now() })),
      );
      expect(Object.fromEntries(seen)).toEqual({
        "parent-0": "parent",
        "parent-1": "parent",
        "child-0": "child",
        "child-1": "child",
      });
      for (const [index, sessionId] of ["parent", "child"].entries()) {
        const outputs = results[index].events.filter((event) => event.type === "tool_end").map((event) => event.output);
        expect(outputs).toEqual([sessionId, sessionId]);
      }
    },
  );

  test("work a tool tracks on its run scope settles after the run closes it and before agent_end", async () => {
    const order: string[] = [];
    const tool: Tool = {
      name: "background",
      description: "Keeps working after returning",
      parameters: z.object({}),
      async execute(_args, context) {
        const scope = context.runScope!;
        scope.track(
          (async () => {
            const { promise, resolve } = Promise.withResolvers<void>();
            scope.closing.addEventListener("abort", () => resolve(), { once: true });
            await promise;
            order.push("closing");
            await Promise.resolve();
            order.push("work settled");
          })(),
        );
        return { output: "started" };
      },
    };
    const streamFn = createMockStreamFunction([
      makeAssistant([{ type: "tool_call", id: "tc-1", name: "background", input: {} }], "tool_use"),
      makeAssistant([{ type: "text", text: "done" }]),
    ]);
    const agent = new Agent(TEST_MODEL, [], [tool], { llmMsgStreamFn: streamFn });
    agent.subscribe((event) => {
      if (event.type === "agent_end") order.push("agent_end");
    });

    await agent.prompt({ role: "user", content: "Start", timestamp: Date.now() });
    expect(order).toEqual(["closing", "work settled", "agent_end"]);
  });

  test("a run scope signal follows the run abort, not a tool batch interrupt", async () => {
    const scopes: Array<{ batch: AbortSignal; run: AbortSignal }> = [];
    const tool: Tool = {
      name: "probe",
      description: "Records its signals",
      parameters: z.object({}),
      async execute(_args, context) {
        scopes.push({ batch: context.signal, run: context.runScope!.signal });
        agent.interruptTools();
        return { output: "ok" };
      },
    };
    const streamFn = createMockStreamFunction([
      makeAssistant([{ type: "tool_call", id: "tc-1", name: "probe", input: {} }], "tool_use"),
      makeAssistant([{ type: "text", text: "done" }]),
    ]);
    const agent = new Agent(TEST_MODEL, [], [tool], { llmMsgStreamFn: streamFn });
    const controller = new AbortController();
    await agent.prompt({ role: "user", content: "Start", timestamp: Date.now() }, controller.signal);
    expect(scopes[0]?.batch.aborted).toBe(true);
    expect(scopes[0]?.run.aborted).toBe(false);
    controller.abort();
    expect(scopes[0]?.run.aborted).toBe(true);
  });

  test("text-only response: single turn", async () => {
    const msg = makeAssistant([{ type: "text", text: "Hello!" }]);
    const streamFn = createMockStreamFunction([msg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events, result } = await runAgent(agent, { role: "user", content: "hi", timestamp: Date.now() });

    const types = events.map((e) => e.type);
    expect(types).toContain("agent_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("message_start");
    expect(types).toContain("message_end");
    expect(types).toContain("turn_end");
    expect(types).toContain("agent_end");

    const agentEnd = events.find((event) => event.type === "agent_end");
    expect(agentEnd).toMatchObject({ type: "agent_end", stopReason: "completed" });

    expect(result.length).toBeGreaterThan(1); // user + assistant
  });

  test("provider failure reports a failed outer stop reason", async () => {
    const streamFn: StreamFunction = () => {
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (event) => event.type === "done" || event.type === "error",
        (event) => {
          if (event.type === "done") return { message: event.message };
          throw (event as { type: "error"; error: Error }).error;
        },
      );
      queueMicrotask(() => {
        stream.push({ type: "start" });
        stream.push({ type: "error", error: new Error("provider failed") });
      });
      return stream;
    };
    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
      effort: "medium",
      retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
      llmMsgStreamFn: streamFn,
    });
    const events: CoreAgentEvent[] = [];
    const unsubscribe = agent.subscribe((event) => events.push(event));

    await expect(agent.prompt({ role: "user", content: "fail", timestamp: Date.now() })).rejects.toThrow(
      "provider failed",
    );
    unsubscribe();

    expect(events.filter((event) => event.type === "agent_end")).toEqual([
      expect.objectContaining({ type: "agent_end", stopReason: "failed" }),
    ]);
  });

  test("external abort reports an interrupted outer stop reason", async () => {
    const controller = new AbortController();
    controller.abort();
    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
      effort: "medium",
      llmMsgStreamFn: createMockStreamFunction([makeAssistant([{ type: "text", text: "unused" }])]),
    });

    const { events } = await runAgent(
      agent,
      { role: "user", content: "stop", timestamp: Date.now() },
      controller.signal,
    );

    expect(events.filter((event) => event.type === "agent_end")).toEqual([
      expect.objectContaining({ type: "agent_end", stopReason: "interrupted" }),
    ]);
  });

  test("tool call: native search continuation → tool → response", async () => {
    const firstPause = pausedSearch("search_1");
    firstPause.usage.inputTokens = 90_000;
    const secondPause = pausedSearch("search_2");
    secondPause.usage.inputTokens = 90_000;
    const toolCallMsg = makeAssistant(
      [{ type: "tool_call", id: "tc_1", name: "echo", input: { message: "hello" } }],
      "tool_use",
    );
    toolCallMsg.usage.inputTokens = 90_000;
    const responseMsg = makeAssistant([{ type: "text", text: "The echo returned: hello" }]);
    const streamFn = createMockStreamFunction([firstPause, secondPause, toolCallMsg, responseMsg]);
    const snapshots: StreamContext[] = [];
    const compactionInputs: NativeCompactionInput[] = [];
    const compactionCounts: number[] = [];
    let reminders = 0;
    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [echoTool], {
      effort: "medium",
      llmMsgStreamFn: (model, context, options) => {
        snapshots.push({ ...context, messages: [...context.messages] });
        compactionCounts.push(compactionInputs.length);
        return streamFn(model, context, options);
      },
      llmCompactionFn: async (input) => {
        compactionInputs.push(input);
        return { status: "ok", compactionSummary: { type: "compaction", content: "summary" } };
      },
      loopHooks: [
        {
          id: "reminder",
          beforeTurn() {
            reminders += 1;
            return [{ source: "reminder", content: `reminder ${reminders}` }];
          },
        },
      ],
    });
    agent.subscribe((event) => {
      if (event.type === "turn_end" && event.turnId === "turn-1") {
        agent.steer({ role: "user", content: "queued correction", timestamp: 2 }, "correction");
      }
    });
    const user = { role: "user" as const, content: `echo hello ${"x".repeat(200_000)}`, timestamp: 1 };
    const { events } = await runAgent(agent, user);

    const types = events.map((event) => event.type);
    expect(types).toContain("tool_start");
    expect(types).toContain("tool_end");
    expect(types.filter((type) => type === "turn_start")).toHaveLength(4);
    expect(types.filter((type) => type === "usage")).toHaveLength(4);
    expect(snapshots[1]?.messages.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    expect(snapshots[2]?.messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "assistant"]);
    expect(
      snapshots[3]?.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["queued correction", "reminder 2"]);
    expect(reminders).toBe(2);
    expect(events.filter((event) => event.type === "steering_injected")).toEqual([
      expect.objectContaining({ steerIds: ["correction"] }),
    ]);
    expect(compactionCounts).toEqual([0, 0, 0, 1]);
    expect(compactionInputs[0]?.messages.filter((message) => message.role === "assistant")).toHaveLength(3);
    const wire = await convertMessages(snapshots[2]!.messages);
    expect(wire.filter((message) => message.role === "assistant").map((message) => message.content)).toEqual([
      [{ type: "server_tool_use", id: "search_1", name: "tool_search_tool_bm25", input: { query: "echo" } }],
      [{ type: "server_tool_use", id: "search_2", name: "tool_search_tool_bm25", input: { query: "echo" } }],
    ]);
    const toolEnd = events.find((event) => event.type === "tool_end") as Extract<CoreAgentEvent, { type: "tool_end" }>;
    expect(toolEnd.toolName).toBe("echo");
    expect(toolEnd.output).toBe("hello");
    const tools = snapshots[0]!.tools;
    expect(tools).toHaveLength(1);
    const tool = tools[0];
    expect(tool.kind).toBe("function");
    if (tool.kind !== "function") throw new Error("Expected a function tool definition");
    expect(tool.name).toBe("echo");
    expect(tool.description).toBe("Echo a message");
    expect(tool.inputSchema).toHaveProperty("properties");
    expect((tool.inputSchema as Record<string, unknown>).properties).toHaveProperty("message");
  });

  test("tool schemas: Zod types converted to valid JSON Schema in StreamContext", async () => {
    const complexTool: Tool = {
      name: "complex",
      description: "Tool with diverse param types",
      parameters: z.object({
        query: z.string().describe("Search query"),
        limit: z.number().optional().describe("Max results"),
        recursive: z.boolean().describe("Recurse into subdirs"),
        extensions: z.array(z.string()).describe("File extensions"),
        mode: z.enum(["exact", "fuzzy", "regex"]).describe("Match mode"),
      }),
      async execute() {
        return { output: "ok" };
      },
    };

    const msg = makeAssistant([{ type: "text", text: "done" }]);
    const streamFn = createMockStreamFunction([msg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [complexTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    await runAgent(agent, { role: "user", content: "test", timestamp: Date.now() });

    const tools = streamFn.contexts[0].tools;
    expect(tools).toHaveLength(1);

    const tool = tools[0];
    expect(tool.kind).toBe("function");
    if (tool.kind !== "function") throw new Error("Expected a function tool definition");
    const schema = tool.inputSchema as Record<string, unknown>;
    const props = schema.properties as Record<string, Record<string, unknown>>;
    const required = schema.required as string[];

    expect(required).toContain("query");
    expect(required).toContain("recursive");
    expect(required).toContain("extensions");
    expect(required).toContain("mode");
    expect(required).not.toContain("limit");

    expect(props.query.type).toBe("string");
    expect(props.limit.type).toBe("number");
    expect(props.recursive.type).toBe("boolean");
    expect(props.extensions.type).toBe("array");
    expect(props.mode).toHaveProperty("enum");
    expect(props.mode.enum as string[]).toEqual(["exact", "fuzzy", "regex"]);

    expect(props.query.description).toBe("Search query");
    expect(props.extensions.description).toBe("File extensions");
  });

  test("unknown tool: error result fed back to LLM", async () => {
    const toolCallMsg = makeAssistant([{ type: "tool_call", id: "tc_1", name: "nonexistent", input: {} }], "tool_use");
    const responseMsg = makeAssistant([{ type: "text", text: "Sorry, that tool doesn't exist" }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [echoTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events } = await runAgent(agent, { role: "user", content: "use fake tool", timestamp: Date.now() });

    const toolEnd = events.find((e) => e.type === "tool_end") as Extract<CoreAgentEvent, { type: "tool_end" }>;
    expect(toolEnd.isError).toBe(true);
    expect(toolEnd.output).toContain("Unknown tool");
  });

  test("tool metadata is preserved on tool_end and tool_result messages", async () => {
    const toolCallMsg = makeAssistant(
      [{ type: "tool_call", id: "tc_1", name: "scope_error", input: { path: "/" } }],
      "tool_use",
    );
    const responseMsg = makeAssistant([{ type: "text", text: "I need a narrower path." }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [scopeErrorTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events, result } = await runAgent(agent, { role: "user", content: "search /", timestamp: Date.now() });

    const toolEnd = events.find((e) => e.type === "tool_end") as Extract<CoreAgentEvent, { type: "tool_end" }>;
    expect(toolEnd.metadata).toEqual({ error: true, status: invalidScopeStatus });
    expect(toolEnd.isError).toBe(true);

    const turnEnd = events.find((e) => e.type === "turn_end") as Extract<CoreAgentEvent, { type: "turn_end" }>;
    expect(turnEnd.toolResults[0].metadata).toEqual({ error: true, status: invalidScopeStatus });
    expect(turnEnd.toolResults[0].isError).toBe(true);

    const toolResult = result.find((message) => message.role === "tool_result");
    expect(toolResult?.metadata).toEqual({ error: true, status: invalidScopeStatus });
    expect(toolResult?.isError).toBe(true);
  });

  test("parallel tools: all supportParallel=true → parallel execution (all tool_start before tool_end)", async () => {
    const toolA = createParallelTool("ptool_a", 50);
    const toolB = createParallelTool("ptool_b", 50);

    const toolCallMsg = makeAssistant(
      [
        { type: "tool_call", id: "tc_1", name: "ptool_a", input: { query: "hello" } },
        { type: "tool_call", id: "tc_2", name: "ptool_b", input: { query: "world" } },
      ],
      "tool_use",
    );
    const responseMsg = makeAssistant([{ type: "text", text: "done" }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [toolA, toolB], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    const types = events.map((e) => e.type);
    const firstToolEnd = types.indexOf("tool_end");
    const toolStarts = types.filter((t) => t === "tool_start");
    const toolStartIndices: number[] = [];
    for (let i = 0; i < types.length; i++) {
      if (types[i] === "tool_start") toolStartIndices.push(i);
    }

    expect(toolStarts).toHaveLength(2);
    expect(toolStartIndices.every((idx) => idx < firstToolEnd)).toBe(true);

    expect(toolA.calls).toHaveLength(1);
    expect(toolB.calls).toHaveLength(1);
    const timeDiff = Math.abs(toolA.calls[0] - toolB.calls[0]);
    expect(timeDiff).toBeLessThan(30);
  });

  test("mixed tools: sequential + parallel → sequential fallback", async () => {
    const toolA = createParallelTool("ptool_a", 50);

    const toolCallMsg = makeAssistant(
      [
        { type: "tool_call", id: "tc_1", name: "ptool_a", input: { query: "hello" } },
        { type: "tool_call", id: "tc_2", name: "seq_tool", input: { data: "world" } },
      ],
      "tool_use",
    );
    const responseMsg = makeAssistant([{ type: "text", text: "done" }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [toolA, sequentialTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    const types = events.map((e) => e.type);
    const toolEvents = types.filter((t) => t === "tool_start" || t === "tool_end");
    expect(toolEvents).toEqual(["tool_start", "tool_end", "tool_start", "tool_end"]);
  });

  test("single parallel tool: no parallel path (length must be > 1)", async () => {
    const toolA = createParallelTool("ptool_a", 10);

    const toolCallMsg = makeAssistant(
      [{ type: "tool_call", id: "tc_1", name: "ptool_a", input: { query: "solo" } }],
      "tool_use",
    );
    const responseMsg = makeAssistant([{ type: "text", text: "done" }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [toolA], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    const toolEnds = events.filter((e) => e.type === "tool_end") as Extract<CoreAgentEvent, { type: "tool_end" }>[];
    expect(toolEnds).toHaveLength(1);
    expect(toolEnds[0].output).toBe("ptool_a:solo");
  });

  test("tool without supportParallel flag: treated as sequential (default false)", async () => {
    const toolCallMsg = makeAssistant(
      [
        { type: "tool_call", id: "tc_1", name: "echo", input: { message: "a" } },
        { type: "tool_call", id: "tc_2", name: "echo", input: { message: "b" } },
      ],
      "tool_use",
    );
    const responseMsg = makeAssistant([{ type: "text", text: "done" }]);
    const streamFn = createMockStreamFunction([toolCallMsg, responseMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [echoTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    const types = events.map((e) => e.type);
    const toolEvents = types.filter((t) => t === "tool_start" || t === "tool_end");
    expect(toolEvents).toEqual(["tool_start", "tool_end", "tool_start", "tool_end"]);
  });

  test("parallel abort preserves completed results and stops before another model response", async () => {
    const abortTool = createParallelAbortTool("abort_tool");
    const toolB = createParallelTool("ptool_b", 10);

    const toolCallMsg = makeAssistant(
      [
        { type: "tool_call", id: "tc_1", name: "abort_tool", input: { query: "stop" } },
        { type: "tool_call", id: "tc_2", name: "ptool_b", input: { query: "later" } },
      ],
      "tool_use",
    );
    const streamFn = createMockStreamFunction([toolCallMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [abortTool, toolB], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events, result } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool_start")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool_end")).toHaveLength(2);
    const toolResults = result.filter((message) => message.role === "tool_result");
    expect(toolResults).toMatchObject([
      { toolCallId: "tc_1", output: "abort_tool:stop" },
      { toolCallId: "tc_2", output: "ptool_b:later" },
    ]);
  });

  test("aborted single tool: result stays in conversation (no orphaned tool_use)", async () => {
    // Reproduces the Anthropic 400 "tool_use ids were found without tool_result
    // blocks" case: a tool aborts mid-turn and its result must remain paired with
    // the assistant tool_use in the agent's in-memory conversation.
    const abortTool: Tool = {
      name: "abort_tool",
      description: "A tool that requests abort",
      parameters: z.object({ query: z.string() }),
      async execute(args: { query: string }) {
        return { output: `aborted:${args.query}`, abortRequested: true };
      },
    };

    const toolCallMsg = makeAssistant(
      [{ type: "tool_call", id: "tc_1", name: "abort_tool", input: { query: "stop" } }],
      "tool_use",
    );
    const streamFn = createMockStreamFunction([toolCallMsg]);

    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [abortTool], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    });

    const { events, result } = await runAgent(agent, { role: "user", content: "go", timestamp: Date.now() });

    const assistant = result.find((message) => message.role === "assistant") as AssistantMessage;
    const toolUseIds = assistant.content.filter((block) => block.type === "tool_call").map((block) => block.id);
    const toolResultIds = result
      .filter((message) => message.role === "tool_result")
      .map((message) => (message as { toolCallId: string }).toolCallId);

    // Invariant: every tool_use in the conversation has a matching tool_result.
    expect(toolResultIds.sort()).toEqual(toolUseIds.sort());
    expect(events.filter((event) => event.type === "agent_end")).toEqual([
      expect.objectContaining({ type: "agent_end", stopReason: "interrupted" }),
    ]);
  });
});

describe("Agent compactionSummary persistence", () => {
  test("auto-compaction excludes the fresh user message and appends it after native state", async () => {
    const compactionSummary = { type: "compaction", encrypted_content: "opaque-blob" };
    const compactionInputs: NativeCompactionInput[] = [];
    const nativeCompactFn: NativeCompactFn = async (input) => {
      compactionInputs.push(input);
      return { status: "ok", summary: "compacted", compactionSummary };
    };
    const streamFn = createMockStreamFunction([
      makeAssistant([{ type: "text", text: "first response" }]),
      makeAssistant([{ type: "text", text: "second response" }]),
    ]);
    const agent = new Agent({ ...TEST_MODEL, contextWindow: 200_000 }, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: nativeCompactFn,
      compaction: { reservePercent: 70 },
    });
    const first = { role: "user" as const, content: `first-${"x".repeat(300_000)}`, timestamp: Date.now() };
    const fresh = { role: "user" as const, content: "fresh user request", timestamp: Date.now() };

    await agent.prompt(first);
    await agent.prompt(fresh);

    expect(compactionInputs).toHaveLength(1);
    expect(compactionInputs[0]?.messages).toContainEqual(first);
    expect(compactionInputs[0]?.messages).not.toContainEqual(fresh);
    expect(streamFn.contexts[1]?.messages.filter((message) => message.role === "user")).toEqual([fresh]);
    expect(streamFn.contexts[1]?.messages).not.toContainEqual(first);
  });

  test("prompt() persists compactionSummary produced by auto-compaction across calls", async () => {
    const compactionSummary = { type: "compaction", encrypted_content: "opaque-blob" };

    const nativeCompactFn: NativeCompactFn = async (_input: NativeCompactionInput) => ({
      status: "ok",
      summary: "compacted",
      compactionSummary,
    });

    // contextWindow=100, reservePercent=90 → threshold=10 tokens
    // The assistant mock returns usage={inputTokens:10, outputTokens:5, ...} = 15 total,
    // which exceeds the threshold on the second prompt call, triggering auto-compaction.
    const smallModel: Model = {
      modelId: "test-model",
      provider: "anthropic",
      contextWindow: 200_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
    };

    const assistantMsg = makeAssistant([{ type: "text", text: "ok" }]);
    const streamFn = createMockStreamFunction([assistantMsg, assistantMsg]);

    const agent = new Agent(smallModel, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: nativeCompactFn,
      compaction: { reservePercent: 70 },
    });

    const bigContent = "x".repeat(200_001);

    // First prompt: no compaction (first turn, not enough history)
    await agent.prompt({ role: "user", content: "first" + bigContent, timestamp: Date.now() });
    const summaryAfterFirst = (agent as unknown as { compactionSummary?: Record<string, unknown> }).compactionSummary;
    expect(summaryAfterFirst).toBeUndefined();

    // Second prompt: total messages (~100k tokens) exceed threshold (60k = 200k × 0.3)
    // Auto-compaction fires and the returned compactionSummary must be persisted on the Agent.
    await agent.prompt({ role: "user", content: "second" + bigContent, timestamp: Date.now() });
    const summaryAfterSecond = (agent as unknown as { compactionSummary?: Record<string, unknown> }).compactionSummary;

    expect(summaryAfterSecond).toEqual(compactionSummary);
  });

  test("enabled:false disables automatic compaction even over the threshold", async () => {
    let nativeCalls = 0;
    const nativeCompactFn: NativeCompactFn = async (_input: NativeCompactionInput) => {
      nativeCalls += 1;
      return { status: "ok", summary: "compacted", compactionSummary: { type: "compaction" } };
    };

    const assistantMsg = makeAssistant([{ type: "text", text: "ok" }]);
    const streamFn = createMockStreamFunction([assistantMsg, assistantMsg]);

    // Same over-threshold setup as the persistence test above, but with compaction disabled.
    const agent = new Agent(
      {
        modelId: "test-model",
        provider: "anthropic",
        contextWindow: 200_000,
        maxOutputTokens: 4096,
        supportsThinking: false,
      },
      [{ label: "sys", content: "sys" }],
      [],
      {
        effort: "medium",
        llmMsgStreamFn: streamFn,
        llmCompactionFn: nativeCompactFn,
        compaction: { enabled: false, reservePercent: 70 },
      },
    );

    const bigContent = "x".repeat(200_001);
    await agent.prompt({ role: "user", content: `first${bigContent}`, timestamp: Date.now() });
    await agent.prompt({ role: "user", content: `second${bigContent}`, timestamp: Date.now() });

    expect(nativeCalls).toBe(0);
    const summary = (agent as unknown as { compactionSummary?: Record<string, unknown> }).compactionSummary;
    expect(summary).toBeUndefined();
  });

  test("a failed proactive compaction does not fail the turn", async () => {
    let nativeCalls = 0;
    const nativeCompactFn: NativeCompactFn = async () => {
      nativeCalls += 1;
      throw new Error("compaction exploded");
    };
    const streamFn = createMockStreamFunction([
      makeAssistant([{ type: "text", text: "first response" }]),
      makeAssistant([{ type: "text", text: "second response" }]),
    ]);
    const agent = new Agent({ ...TEST_MODEL, contextWindow: 200_000 }, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: nativeCompactFn,
      compaction: { reservePercent: 70 },
    });
    const first = { role: "user" as const, content: `first-${"x".repeat(300_000)}`, timestamp: Date.now() };
    const fresh = { role: "user" as const, content: "fresh user request", timestamp: Date.now() };

    await agent.prompt(first);
    const result = await agent.prompt(fresh);

    expect(nativeCalls).toBe(1);
    expect(streamFn.contexts[1]?.messages).toContainEqual(first);
    expect(streamFn.contexts[1]?.messages).toContainEqual(fresh);
    expect(result.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "second response" }] });
  });
});

describe("Agent input budget", () => {
  const model = { ...TEST_MODEL, contextWindow: 8_000, maxOutputTokens: 1_000 };
  const large = `start-${"界".repeat(120_000)}-end`;
  const reply = makeAssistant([{ type: "text", text: "ok" }]);

  test("keeps a large paste readable without replacing the transcript or re-saving it on follow-up", async () => {
    const saved: string[] = [];
    const stream = createMockStreamFunction([reply, reply]);
    const agent = new Agent(model, [], [], {
      llmMsgStreamFn: stream,
      toolOutputStore: {
        async save(text) {
          saved.push(text);
          return "/tmp/original.txt";
        },
      },
    });
    const paste = { role: "user", content: large, timestamp: 1 } as const;
    await agent.prompt(paste);
    await agent.prompt({ role: "user", content: "continue", timestamp: 2 });

    expect(saved).toEqual([large]);
    for (const context of stream.contexts) {
      const preview = context.messages[0];
      if (preview.role !== "user" || typeof preview.content !== "string") throw new Error("expected text");
      expect(preview.content).toContain("/tmp/original.txt");
      expect(preview.content.startsWith("start-")).toBe(true);
      expect(preview.content.endsWith("-end")).toBe(true);
      expect(preview.content.length).toBeLessThan(model.contextWindow);
    }
    expect(agent.getMessages()[0]).toEqual({ ...paste, content: large });
    expect(stream.contexts[1].messages[2]).toMatchObject({ content: "continue" });
  });

  test("a new paste does not evict the already sent prefix or force history compaction", async () => {
    const prior = { role: "user", content: "p".repeat(240_000), timestamp: 1 } as const;
    const fresh = { role: "user", content: "f".repeat(160_000), timestamp: 2 } as const;
    const stream = createMockStreamFunction([reply, reply]);
    const saved: string[] = [];
    const agent = new Agent(TEST_MODEL, [], [], {
      llmMsgStreamFn: stream,
      llmCompactionFn: async () => ({ status: "ok", compactionSummary: { type: "compaction" } }),
      toolOutputStore: { save: async (value) => `/inputs/${saved.push(value)}` },
    });
    await agent.prompt(prior);
    const first = await toResponseInputItems({ messages: stream.contexts[0].messages, provider: "chatgpt" });
    const baseline = createResponsesChainBaseline({ input: first.slice(0, 1) }, "response", first.slice(1));
    await agent.prompt(fresh);
    const messages = stream.contexts[1].messages.slice(0, 3);
    const input = await toResponseInputItems({ messages, provider: "chatgpt" });
    expect(saved).toEqual([fresh.content]);
    expect(planResponsesChainedInput(baseline, { input })).toEqual({
      previousResponseId: "response",
      input: [input[2]],
    });
    expect(JSON.stringify(input[2])).toContain("/inputs/1");
  });

  test("a hook on a tool round shortens the new injection before a larger cached prompt", async () => {
    const tool = makeAssistant(
      [{ type: "tool_call", id: "echo-1", name: "echo", input: { message: "ok" } }],
      "tool_use",
    );
    const stream = createMockStreamFunction([tool, reply]);
    const prior = { role: "user", content: "p".repeat(18_000), timestamp: 1 } as const;
    const added = "a".repeat(14_000);
    const saved: string[] = [];
    const agent = new Agent(model, [], [echoTool], {
      llmMsgStreamFn: stream,
      loopHooks: [
        { id: "extra", beforeTurn: ({ turnId }) => (turnId === "turn-2" ? [{ source: "extra", content: added }] : []) },
      ],
      toolOutputStore: { save: async (value) => `/inputs/${saved.push(value)}` },
    });
    await agent.prompt(prior);
    expect(saved).toEqual([added]);
    expect(stream.contexts[1].messages[0]).toEqual(prior);
    expect(stream.contexts[1].messages[2]).toMatchObject({ role: "tool_result", toolCallId: "echo-1" });
  });

  test("budgets steering and hook text together after injection, retaining images and small instructions", async () => {
    const stream = createMockStreamFunction([reply]);
    const image = { type: "local_image", path: "photo.png", mediaType: "image/png" } as const;
    const text = "x".repeat(16_000);
    const saved: string[] = [];
    const agent = new Agent(model, [], [], {
      llmMsgStreamFn: stream,
      loopHooks: [{ id: "extra", beforeTurn: () => [{ source: "extra", content: text }] }],
      toolOutputStore: { save: async (value) => `/tmp/input-${saved.push(value)}` },
    });
    agent.steer({
      role: "user",
      content: [{ type: "text", text: "inspect" }, image, { type: "text", text }],
      timestamp: 2,
    });
    await agent.prompt({ role: "user", content: "compare", timestamp: 1 });
    const messages = stream.contexts[0].messages;
    expect(saved).toEqual([text]);
    expect(messages[0]).toMatchObject({ content: "compare" });
    expect(messages[1]).toMatchObject({ content: [{ type: "text", text: "inspect" }, image, { type: "text" }] });
    expect(JSON.stringify(messages)).toContain("/tmp/input-1");
    expect(estimateTokens(messages)).toBeLessThanOrEqual(model.contextWindow - model.maxOutputTokens);
  });

  test("bounds restored text for both native compaction and sampling when compaction overflows", async () => {
    const stream = createMockStreamFunction([reply]);
    const history = { role: "user", content: large.repeat(2), timestamp: 1 } as const;
    const checkpoint = { type: "compaction", encrypted_content: "prior" };
    const attempts: NativeCompactionInput[] = [];
    const agent = new Agent(model, [], [], {
      llmMsgStreamFn: stream,
      llmCompactionFn: async (input) => {
        attempts.push(input);
        throw new ProviderError("overflow", "context_overflow", false);
      },
      toolOutputStore: { save: async () => "/tmp/restored.txt" },
    });
    agent.restoreCompactionState([history], checkpoint);
    const fresh = { role: "user", content: "continue", timestamp: 2 } as const;
    await agent.prompt(fresh);

    expect(attempts).toHaveLength(1);
    for (const context of [attempts[0], stream.contexts[0]]) {
      expect(context.compactionSummary).toBe(checkpoint);
      expect(estimateTokens(context.messages)).toBeLessThan(model.contextWindow);
      const first = context.messages[0];
      expect(first.role === "user" && first.content).toContain("/tmp/restored.txt");
    }
    expect(stream.contexts[0].messages[1]).toEqual(fresh);
    expect(agent.getMessages()[0]).toEqual(history);
  });

  test("a failed spill never submits a partial request claiming the original is accessible", async () => {
    const stream = createMockStreamFunction([reply]);
    const agent = new Agent(model, [], [], {
      llmMsgStreamFn: stream,
      toolOutputStore: {
        async save() {
          throw new Error("disk full");
        },
      },
    });
    await expect(agent.prompt({ role: "user", content: large, timestamp: 1 })).rejects.toThrow("disk full");
    expect(stream.contexts).toHaveLength(0);
    expect(agent.getMessages()).toEqual([]);
  });
});

describe("Agent automatic compaction eligibility", () => {
  test("does not compact a threshold-triggered candidate below 50,000 estimated tokens", async () => {
    let summaryCalls = 0;
    const streamFn = createMockStreamFunction([makeAssistant([{ type: "text", text: "sampled original" }])]);
    const agent = new Agent({ ...TEST_MODEL, contextWindow: 20_000 }, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: (model, context, options) => {
        if (context.systemPrompt[0]?.label !== "sys") summaryCalls += 1;
        return streamFn(model, context, options);
      },
      compaction: { reservePercent: 50 },
    });
    const original = "x".repeat(12_000 * 4);

    const result = await agent.prompt({ role: "user", content: original, timestamp: Date.now() });

    expect(summaryCalls).toBe(0);
    expect(streamFn.contexts).toHaveLength(1);
    expect(streamFn.contexts[0]?.messages[0]).toMatchObject({ role: "user", content: original });
    expect(result[0]).toMatchObject({ role: "user", content: original });
  });
});

describe("Agent context overflow compaction", () => {
  function createContextOverflowStream(
    failuresBeforeSuccess: number,
  ): StreamFunction & { callCount: () => number; contexts: StreamContext[] } {
    let calls = 0;
    const contexts: StreamContext[] = [];
    const streamFn: StreamFunction = (_model, context, _options) => {
      calls++;
      contexts.push(context);
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (event) => event.type === "done" || event.type === "error",
        (event) => {
          if (event.type === "done") return { message: event.message };
          throw (event as { type: "error"; error: Error }).error;
        },
      );
      stream.result().catch(() => {});

      setTimeout(() => {
        stream.push({ type: "start" });
        if (calls <= failuresBeforeSuccess) {
          stream.push({
            type: "error",
            error: new ProviderError("Context overflow", "context_overflow", false),
          });
          return;
        }
        const message = makeAssistant([{ type: "text", text: "recovered" }]);
        stream.push({ type: "done", stopReason: "end_turn", message });
      }, 0);

      return stream;
    };

    return Object.assign(streamFn, { callCount: () => calls, contexts });
  }

  test("bypasses the minimum once and retries after shrinking on confirmed context_overflow", async () => {
    let compactCalls = 0;
    const compactionInputs: NativeCompactionInput[] = [];
    const nativeCompactFn: NativeCompactFn = async (input: NativeCompactionInput) => {
      compactCalls++;
      compactionInputs.push(input);
      return { status: "ok", summary: "forced summary" };
    };
    const streamFn = createContextOverflowStream(1);
    const agent = new Agent(TEST_MODEL, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: nativeCompactFn,
    });
    const history = { role: "user" as const, content: "older history ".repeat(100), timestamp: Date.now() };
    agent.restore([history]);

    const fresh = {
      role: "user" as const,
      content: "x".repeat((NATIVE_COMPACTION_MIN_INPUT_TOKENS - 1) * 4),
      timestamp: Date.now(),
    };
    const result = await agent.prompt(fresh);

    expect(streamFn.callCount()).toBe(2);
    expect(compactCalls).toBe(1);
    expect(compactionInputs[0]?.messages).toEqual([history]);
    expect(compactionInputs[0]?.messages).not.toContainEqual(fresh);
    expect(result.at(-1)?.role).toBe("assistant");
    expect(
      streamFn.contexts[1].messages.some(
        (message) =>
          message.role === "user" && typeof message.content === "string" && message.content.includes("forced summary"),
      ),
    ).toBe(true);
  });

  test("surfaces the original overflow without retrying when forced compaction does not shrink", async () => {
    let compactCalls = 0;
    let providerCalls = 0;
    const originalOverflow = new ProviderError("Original context overflow", "context_overflow", false);
    const streamFn: StreamFunction = () => {
      providerCalls += 1;
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (event) => event.type === "done" || event.type === "error",
        (event) => {
          if (event.type === "done") return { message: event.message };
          throw (event as { type: "error"; error: Error }).error;
        },
      );
      stream.result().catch(() => {});
      queueMicrotask(() => {
        stream.push({ type: "start" });
        stream.push({ type: "error", error: originalOverflow });
      });
      return stream;
    };
    const agent = new Agent(TEST_MODEL, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: async () => {
        compactCalls += 1;
        return {
          status: "ok",
          summary: "s".repeat(NATIVE_COMPACTION_MIN_INPUT_TOKENS * 4),
        };
      },
    });
    const history = { role: "user" as const, content: "history", timestamp: Date.now() };
    agent.restore([history]);

    let thrown: unknown;
    try {
      await agent.prompt({ role: "user", content: "small source", timestamp: Date.now() });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(originalOverflow);
    expect(providerCalls).toBe(1);
    expect(compactCalls).toBe(1);
    expect(agent.getMessages()).toEqual([history]);
  });

  test("surfaces the original overflow when the bounded recovery compaction throws", async () => {
    let compactCalls = 0;
    let providerCalls = 0;
    const originalOverflow = new ProviderError("Original context overflow", "context_overflow", false);
    const streamFn: StreamFunction = () => {
      providerCalls += 1;
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (event) => event.type === "done" || event.type === "error",
        (event) => {
          if (event.type === "done") return { message: event.message };
          throw (event as { type: "error"; error: Error }).error;
        },
      );
      stream.result().catch(() => {});
      queueMicrotask(() => {
        stream.push({ type: "start" });
        stream.push({ type: "error", error: originalOverflow });
      });
      return stream;
    };
    const agent = new Agent(TEST_MODEL, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: async () => {
        compactCalls += 1;
        throw new Error("recovery compaction failed");
      },
    });
    agent.restore([{ role: "user", content: "history", timestamp: Date.now() }]);

    let thrown: unknown;
    try {
      await agent.prompt({ role: "user", content: "small source", timestamp: Date.now() });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(originalOverflow);
    expect(providerCalls).toBe(1);
    expect(compactCalls).toBe(1);
  });

  test("recovers once when the provider counts a dense paste above the estimate", async () => {
    const stream = createContextOverflowStream(1);
    const agent = new Agent(TEST_MODEL, [], [], {
      llmMsgStreamFn: stream,
      toolOutputStore: { save: async () => "/tmp/dense.txt" },
    });
    const text = "界".repeat(120_000);
    await agent.prompt({ role: "user", content: text, timestamp: 1 });
    await agent.prompt({ role: "user", content: "continue", timestamp: 2 });
    expect(stream.callCount()).toBe(3);
    expect(stream.contexts[0].messages[0]).toMatchObject({ content: text });
    for (const context of stream.contexts.slice(1)) {
      const first = context.messages[0];
      expect(first.role === "user" && first.content).toContain("/tmp/dense.txt");
    }
  });

  test("does not compact the fresh user message when no prior history exists", async () => {
    let compactCalls = 0;
    const nativeCompactFn: NativeCompactFn = async (_input: NativeCompactionInput) => {
      compactCalls++;
      return { status: "ok", summary: "forced summary" };
    };
    const streamFn = createContextOverflowStream(2);
    const agent = new Agent(TEST_MODEL, [{ label: "sys", content: "sys" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
      llmCompactionFn: nativeCompactFn,
    });

    await expect(
      agent.prompt({
        role: "user",
        content: "x".repeat(NATIVE_COMPACTION_MIN_INPUT_TOKENS * 4),
        timestamp: Date.now(),
      }),
    ).rejects.toThrow("Context overflow");

    expect(streamFn.callCount()).toBe(1);
    expect(compactCalls).toBe(0);
  });
});
