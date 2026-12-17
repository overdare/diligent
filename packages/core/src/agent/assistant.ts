// @summary Assistant-response streaming helpers and provider debug logging

import { createHash } from "node:crypto";
import { getDiscoveredTools } from "../llm/tool-search-output";
import type { StreamTurnScope } from "../llm/turn-scope";
import type {
  FunctionToolDefinition,
  Model,
  ModelRef,
  ProviderExchange,
  ProviderRetrySummary,
  StreamContext,
  StreamFunction,
  SystemSection,
  ThinkingEffort,
  ToolDefinition,
} from "../llm/types";
import { resolveMaxTokens } from "../llm/types";
import { toToolInputSchema } from "../tool/input-schema";
import type { Tool } from "../tool/types";
import type { AssistantMessage, AssistantMessageTiming, Message } from "../types";
import { checkpointTokens, InputPreviews, inputBudget } from "./input-budget";
import type { AgentStream } from "./types";
import { toSerializableError } from "./util/errors";

function toFunctionToolDefinition(
  tool: Pick<Tool, "name" | "description" | "parameters" | "inputSchema">,
  deferLoading: boolean,
): FunctionToolDefinition {
  return {
    kind: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: toToolInputSchema(tool),
    ...(deferLoading && { deferLoading: true }),
  };
}

export function getModelVisibleTools(model: Model, tools: Tool[], messages: Message[]): ToolDefinition[] {
  const hostedSearch = model.provider === "anthropic";
  let discovered: Map<string, FunctionToolDefinition> | undefined;
  if (model.provider === "gemini" && tools.some((tool) => tool.modelExposure?.kind === "client_tool_search")) {
    discovered = getDiscoveredTools(messages);
  }
  return tools
    .filter((tool) => hostedSearch || tool.exposure !== "deferred" || discovered?.has(tool.name))
    .map((tool) => tool.modelExposure ?? toFunctionToolDefinition(tool, hostedSearch && tool.exposure === "deferred"));
}

function createAssistantMessage(model: ModelRef): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    model,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    stopReason: "end_turn",
    timestamp: Date.now(),
  };
}

function ensureCurrentMessage(
  currentMessage: AssistantMessage | undefined,
  model: ModelRef,
  stream: AgentStream,
  itemId: string,
): AssistantMessage {
  if (currentMessage) return currentMessage;
  const message = createAssistantMessage(model);
  stream.emit({ type: "message_start", itemId, message });
  return message;
}

export async function streamAssistantMessage(
  messages: Message[],
  request: {
    config: {
      model: Model;
      effort: ThinkingEffort;
      fastMode?: boolean;
      localImageLoader?: import("../llm/image-io").LocalImageLoader;
    };
    sessionId?: string;
    signal?: AbortSignal;
    compactionSummary?: Record<string, unknown>;
    turnScope: StreamTurnScope;
    inputPreviews?: InputPreviews;
    freshStart?: number;
  },
  runtime: {
    tools: Tool[];
    systemPrompt: SystemSection[];
    providerStream: StreamFunction;
  },
  stream: AgentStream,
  generateItemId: () => string,
): Promise<AssistantMessage> {
  const { model } = request.config;
  const tools = getModelVisibleTools(model, runtime.tools, messages);
  const budget = inputBudget(model, runtime.systemPrompt, tools) - checkpointTokens(request.compactionSummary);
  const context: StreamContext = {
    localImageLoader: request.config.localImageLoader,
    systemPrompt: runtime.systemPrompt,
    messages: await (request.inputPreviews ?? new InputPreviews()).fit(messages, model, budget, {
      freshStart: request.freshStart,
    }),
    tools,
    compactionSummary: request.compactionSummary,
  };

  const promptHashes = computePromptContextHashes(context);
  stream.emit({
    type: "prompt_signature",
    sessionId: request.sessionId,
    messageCount: context.messages.length,
    signature: promptHashes.join("|"),
    hashes: promptHashes,
  });

  const effort = request.config.model.supportsThinking ? request.config.effort : undefined;
  const fastMode = request.config.model.supportsFastMode ? (request.config.fastMode ?? false) : undefined;
  const streamStartedAt = Date.now();
  const providerStream = runtime.providerStream(request.config.model, context, {
    signal: request.signal,
    effort: request.config.effort,
    fastMode,
    sessionId: request.sessionId,
    maxTokens: resolveMaxTokens(request.config.model),
    turnStateRef: request.turnScope.turnStateRef,
    turnScope: request.turnScope,
  });

  const messageItemId = generateItemId();
  let currentMessage: AssistantMessage | undefined;
  let sawDone = false;
  let exchange: ProviderExchange | undefined;
  let firstOutputAt: number | undefined;

  for await (const event of providerStream) {
    switch (event.type) {
      case "done":
        sawDone = true;
        // Copy: provider-owned messages may be shared, e.g. by mock fixtures.
        currentMessage = {
          ...event.message,
          timing: createAssistantTiming({
            streamStartedAt,
            finishedAt: Date.now(),
            exchange,
            firstOutputAt,
            retry: event.retry,
            effort,
            fastMode,
          }),
        };
        stream.emit({ type: "message_end", itemId: messageItemId, message: currentMessage });
        break;
      case "error":
        providerStream.result().catch(() => {});
        throw event.error;
      case "retry":
        firstOutputAt = undefined;
        if (currentMessage) {
          stream.emit({
            type: "message_discarded",
            itemId: messageItemId,
            error: toSerializableError(event.error),
            nextAttempt: event.attempt,
            maxAttempts: event.maxAttempts,
            delayMs: event.delayMs,
          });
          currentMessage = undefined;
        }
        break;
      case "exchange":
        exchange = event.exchange;
        break;
      case "text_delta":
      case "thinking_delta": {
        currentMessage = ensureCurrentMessage(currentMessage, request.config.model, stream, messageItemId);
        if (event.delta) firstOutputAt ??= Date.now();

        let delta: { type: "text_delta"; delta: string } | { type: "thinking_delta"; delta: string };
        if (event.type === "text_delta") {
          delta = { type: "text_delta", delta: event.delta };
        } else {
          delta = { type: "thinking_delta", delta: event.delta };
        }
        stream.emit({
          type: "message_delta",
          itemId: messageItemId,
          message: currentMessage,
          delta,
        });
        break;
      }
      case "content_block": {
        currentMessage = ensureCurrentMessage(currentMessage, request.config.model, stream, messageItemId);
        firstOutputAt ??= Date.now();
        currentMessage.content.push(event.block);
        stream.emit({
          type: "message_delta",
          itemId: messageItemId,
          message: currentMessage,
          delta: { type: "content_block_delta", block: event.block },
        });
        break;
      }
      case "start":
      case "text_end":
      case "thinking_end":
        break;
      case "tool_call_start":
      case "tool_call_delta":
      case "tool_call_end":
        currentMessage = ensureCurrentMessage(currentMessage, request.config.model, stream, messageItemId);
        firstOutputAt ??= Date.now();
        break;
      case "usage":
        break;
      default: {
        const exhaustive: never = event;
        throw new Error(`Unhandled provider event: ${String(exhaustive)}`);
      }
    }
  }

  if (!sawDone || !currentMessage) {
    if (request.signal?.aborted) {
      throw new Error("Aborted");
    }
    throw new Error("Provider stream ended without producing a message");
  }

  await providerStream.result();
  return currentMessage;
}

/**
 * Durations are relative to the successful attempt's send time. The provider reports it with an
 * `exchange` event; otherwise the retry summary or the local stream start stands in.
 */
function createAssistantTiming(input: {
  streamStartedAt: number;
  finishedAt: number;
  exchange?: ProviderExchange;
  firstOutputAt?: number;
  retry?: ProviderRetrySummary;
  effort?: ThinkingEffort;
  fastMode?: boolean;
}): AssistantMessageTiming {
  const { retry, firstOutputAt } = input;
  let exchange = input.exchange;
  // An exchange from a failed earlier attempt does not describe the successful request.
  if (exchange && retry && exchange.requestStartedAt < retry.finalAttemptStartedAt) exchange = undefined;
  const requestStartedAt = exchange?.requestStartedAt ?? retry?.finalAttemptStartedAt ?? input.streamStartedAt;
  const timing: AssistantMessageTiming = {
    requestStartedAt,
    totalMs: Math.max(0, input.finishedAt - requestStartedAt),
  };
  if (exchange?.firstEventAt !== undefined) timing.firstEventMs = Math.max(0, exchange.firstEventAt - requestStartedAt);
  if (exchange?.firstTokenAt !== undefined) timing.firstTokenMs = Math.max(0, exchange.firstTokenAt - requestStartedAt);
  if (firstOutputAt !== undefined) timing.firstOutputMs = Math.max(0, firstOutputAt - requestStartedAt);
  if (retry) {
    timing.attempts = retry.attempts;
    timing.retryDelayMs = Math.round(retry.delayMs);
  }
  if (exchange) {
    timing.transport = exchange.transport;
    if (exchange.connectionReused !== undefined) timing.connectionReused = exchange.connectionReused;
    if (exchange.chained !== undefined) timing.chained = exchange.chained;
    if (exchange.requestBytes !== undefined) timing.requestBytes = exchange.requestBytes;
    if (exchange.inputItems !== undefined) timing.inputItems = exchange.inputItems;
  }
  if (input.effort !== undefined) timing.effort = input.effort;
  if (input.fastMode !== undefined) timing.fastMode = input.fastMode;
  return timing;
}

function computePromptContextHashes(context: StreamContext): string[] {
  const systemHashes = context.systemPrompt.map((section) => hashSegment("sys", section));
  const toolHashes = context.tools.map((tool) => hashSegment("tool", tool));
  const messageHashes = context.messages.map((message) => hashSegment("msg", message));
  return [...systemHashes, ...toolHashes, ...messageHashes];
}

function hashSegment(kind: "sys" | "tool" | "msg", payload: unknown): string {
  const stable = JSON.stringify({ kind, payload });
  const digest = createHash("sha256").update(stable).digest("hex").slice(0, 6);
  return `${kind}:${digest}`;
}
