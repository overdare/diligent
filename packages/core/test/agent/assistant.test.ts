// @summary Tests for per-call timing recorded on streamed assistant messages
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { streamAssistantMessage } from "../../src/agent/assistant";
import { AgentStream, type CoreAgentEvent } from "../../src/agent/types";
import { EventStream } from "../../src/event-stream";
import { createStreamTurnScope } from "../../src/llm/turn-scope";
import {
  type Model,
  ProviderError,
  type ProviderEvent,
  type ProviderResult,
  type StreamFunction,
} from "../../src/llm/types";
import type { AssistantMessage } from "../../src/types";

const T0 = Date.UTC(2026, 0, 1);

const MODEL: Model = {
  provider: "chatgpt",
  modelId: "test-model",
  contextWindow: 100_000,
  maxOutputTokens: 4096,
  supportsThinking: true,
  supportsFastMode: true,
};

function toolCallMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "tool_call", id: "call_1", name: "read", input: { path: "a.ts" } }],
    model: { provider: MODEL.provider, modelId: MODEL.modelId },
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 12 },
    stopReason: "tool_use",
    timestamp: T0,
  };
}

/** Pushes each event at a fixed clock offset and lets the consumer handle it before the clock moves. */
function scriptedStream(script: Array<[offsetMs: number, event: ProviderEvent]>): StreamFunction {
  return () => {
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return { message: event.message };
        throw (event as { type: "error"; error: Error }).error;
      },
    );
    void (async () => {
      for (const [offsetMs, event] of script) {
        // A macrotask yield, not a delay: the consumer drains the previous event first.
        await Bun.sleep(0);
        setSystemTime(new Date(T0 + offsetMs));
        stream.push(event);
      }
    })();
    return stream;
  };
}

async function run(providerStream: StreamFunction) {
  setSystemTime(new Date(T0));
  const events: CoreAgentEvent[] = [];
  const stream = new AgentStream();
  stream.subscribe((event) => events.push(event));
  let itemId = 0;
  const message = await streamAssistantMessage(
    [{ role: "user", content: "read a.ts", timestamp: T0 }],
    {
      config: { model: MODEL, effort: "high", fastMode: true },
      turnScope: createStreamTurnScope(),
    },
    { tools: [], systemPrompt: [], providerStream },
    stream,
    () => `item_${++itemId}`,
  );
  return { message, events };
}

afterEach(() => {
  setSystemTime();
});

describe("streamAssistantMessage timing", () => {
  test("records first output for a tool-call-only response together with provider exchange facts", async () => {
    const providerMessage = toolCallMessage();
    const exchange = {
      requestStartedAt: T0 + 5,
      transport: "websocket",
      connectionReused: true,
      chained: true,
      requestBytes: 2048,
      inputItems: 3,
    };
    const { message, events } = await run(
      scriptedStream([
        [1, { type: "start" }],
        [105, { type: "exchange", exchange: { ...exchange, firstEventAt: T0 + 105 } }],
        [405, { type: "exchange", exchange: { ...exchange, firstEventAt: T0 + 105, firstTokenAt: T0 + 405 } }],
        [900, { type: "tool_call_start", id: "call_1", name: "read" }],
        [950, { type: "tool_call_delta", id: "call_1", delta: '{"path":"a.ts"}' }],
        [1000, { type: "tool_call_end", id: "call_1", name: "read", input: { path: "a.ts" } }],
        [1500, { type: "done", stopReason: "tool_use", message: providerMessage }],
      ]),
    );

    expect(message.timing).toEqual({
      requestStartedAt: T0 + 5,
      firstEventMs: 100,
      firstTokenMs: 400,
      firstOutputMs: 895,
      totalMs: 1495,
      transport: "websocket",
      connectionReused: true,
      chained: true,
      requestBytes: 2048,
      inputItems: 3,
      effort: "high",
      fastMode: true,
    });
    expect(message.usage.reasoningTokens).toBe(12);
    // The persisted message_end payload and the returned message carry the same timing.
    const end = events.find((event) => event.type === "message_end");
    expect(end?.type === "message_end" && end.message).toEqual(message);
    expect(providerMessage.timing).toBeUndefined();
  });

  test("measures from the successful attempt when a retry discarded earlier output", async () => {
    const { message } = await run(
      scriptedStream([
        [10, { type: "text_delta", delta: "partial" }],
        [
          20,
          {
            type: "retry",
            attempt: 2,
            maxAttempts: 3,
            delayMs: 100,
            error: new ProviderError("drop", "server_error", true),
          },
        ],
        [300, { type: "thinking_delta", delta: "" }],
        [350, { type: "thinking_delta", delta: "plan" }],
        [
          600,
          {
            type: "done",
            stopReason: "tool_use",
            message: toolCallMessage(),
            retry: { attempts: 2, delayMs: 100.4, finalAttemptStartedAt: T0 + 200 },
          },
        ],
      ]),
    );

    // Without an exchange event the retry summary marks the successful attempt's start.
    expect(message.timing).toEqual({
      requestStartedAt: T0 + 200,
      firstOutputMs: 150,
      totalMs: 400,
      attempts: 2,
      retryDelayMs: 100,
      effort: "high",
      fastMode: true,
    });
  });

  test("ignores an exchange reported by a failed earlier attempt", async () => {
    const { message } = await run(
      scriptedStream([
        [
          10,
          { type: "exchange", exchange: { requestStartedAt: T0 + 5, transport: "http_sse", firstEventAt: T0 + 10 } },
        ],
        [
          400,
          {
            type: "done",
            stopReason: "tool_use",
            message: toolCallMessage(),
            retry: { attempts: 2, delayMs: 50, finalAttemptStartedAt: T0 + 100 },
          },
        ],
      ]),
    );

    expect(message.timing).toEqual({
      requestStartedAt: T0 + 100,
      totalMs: 300,
      attempts: 2,
      retryDelayMs: 50,
      effort: "high",
      fastMode: true,
    });
  });
});
