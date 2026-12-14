// @summary Responses API SSE event state machine and handleResponsesAPIEvents for OpenAI-format providers
import type { EventStream } from "../../../event-stream";
import type { ContentBlock, ToolCallBlock } from "../../../types";
import type { Model, ProviderEvent, ProviderExchange, ProviderResult } from "../../types";
import { CLIENT_TOOL_SEARCH_NAME, ProviderError, ProviderErrorType } from "../../types";
import { OpenAIContentAccumulator } from "./content-accumulator";
import { mapStopReason, mapUsage } from "./responses";
import { classifyOpenAIFamilyError } from "./shared";
import {
  applyCompletedResponseFallbacks,
  createProviderToolUseBlock,
  createWebFetchResultBlock,
  createWebSearchResultBlock,
  debugWebSearchPayload,
  extractOutputContentBlocks,
  getProviderToolUseId,
  type OpenAIWebContentState,
} from "./web-content";

type ResponsesAPIState = OpenAIWebContentState & {
  toolCallIdsByItemId: Map<string, string>;
};

type ResponsesUsage = {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
};

type ResponsesAPIDecodedEvent =
  | { kind: "text_delta"; delta: string }
  | { kind: "thinking_delta"; delta: string }
  | { kind: "tool_call_start"; id: string; itemId?: string; name: string }
  | { kind: "provider_web_call_start"; item: Record<string, unknown> }
  | { kind: "tool_call_args_delta"; itemId?: string; delta: string }
  | { kind: "reasoning_done"; itemId?: string; encryptedContent?: string; summaryText: string }
  | { kind: "message_done"; blocks: ContentBlock[] }
  | {
      kind: "tool_call_done";
      id: string;
      name: string;
      args: string;
      responsesItemType: NonNullable<ToolCallBlock["responsesItemType"]>;
    }
  | { kind: "provider_web_call_done"; item: Record<string, unknown> }
  | {
      kind: "response_completed";
      response?: Record<string, unknown>;
      usage?: ResponsesUsage;
      status?: string;
    }
  | {
      kind: "response_incomplete";
      response?: Record<string, unknown>;
      usage?: ResponsesUsage;
      reason?: string;
    }
  | { kind: "response_failed"; message: string; code?: string; usage?: ResponsesUsage }
  | { kind: "provider_error"; message: string; code?: string };

function createResponsesAPIState(): ResponsesAPIState {
  return {
    accumulator: new OpenAIContentAccumulator(),
    pendingProviderToolUses: new Map(),
    pendingWebSearchResults: new Map(),
    pendingWebFetchResults: new Map(),
    toolCallIdsByItemId: new Map(),
  };
}

function decodeResponsesAPIEvent(event: Record<string, unknown>): ResponsesAPIDecodedEvent | undefined {
  const type = event.type as string;

  switch (type) {
    case "response.output_text.delta": {
      const delta = event.delta as string;
      if (!delta) return undefined;
      return { kind: "text_delta", delta };
    }
    case "response.reasoning_summary_text.delta": {
      const delta = event.delta as string;
      if (!delta) return undefined;
      return { kind: "thinking_delta", delta };
    }
    case "response.output_item.added": {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item) return undefined;
      if (item.type === "web_search_call") {
        return { kind: "provider_web_call_start", item };
      }
      if (item.type === "tool_search_call" && item.execution === "client") {
        return {
          kind: "tool_call_start",
          id: (item.call_id as string) ?? "",
          itemId: typeof item.id === "string" ? item.id : undefined,
          name: CLIENT_TOOL_SEARCH_NAME,
        };
      }
      if (item.type !== "function_call") return undefined;
      return {
        kind: "tool_call_start",
        id: (item.call_id as string) ?? "",
        itemId: typeof item.id === "string" ? item.id : undefined,
        name: (item.name as string) ?? "",
      };
    }
    case "response.function_call_arguments.delta": {
      const delta = event.delta as string;
      if (!delta) return undefined;
      return { kind: "tool_call_args_delta", itemId: event.item_id as string | undefined, delta };
    }
    case "response.output_item.done": {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item) return undefined;
      if (item.type === "reasoning") {
        return {
          kind: "reasoning_done",
          itemId: typeof item.id === "string" ? item.id : undefined,
          encryptedContent: typeof item.encrypted_content === "string" ? item.encrypted_content : undefined,
          summaryText: extractReasoningSummaryText(item.summary),
        };
      }
      if (item.type === "message") {
        return { kind: "message_done", blocks: extractOutputContentBlocks(item.content) };
      }
      if (item.type === "function_call") {
        return {
          kind: "tool_call_done",
          responsesItemType: item.type,
          id: (item.call_id as string) ?? "",
          name: (item.name as string) ?? "",
          args: (item.arguments as string) ?? "",
        };
      }
      if (item.type === "tool_search_call" && item.execution === "client") {
        const args = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
        return {
          kind: "tool_call_done",
          responsesItemType: item.type,
          id: (item.call_id as string) ?? "",
          name: CLIENT_TOOL_SEARCH_NAME,
          args,
        };
      }
      if (item.type === "web_search_call") {
        return { kind: "provider_web_call_done", item };
      }
      return undefined;
    }
    case "response.completed": {
      const response = event.response as Record<string, unknown> | undefined;
      if (!response) return undefined;
      return {
        kind: "response_completed",
        response,
        usage: response.usage as ResponsesUsage,
        status: response.status as string | undefined,
      };
    }
    case "response.incomplete": {
      const response = event.response as Record<string, unknown> | undefined;
      const details = response?.incomplete_details as Record<string, unknown> | undefined;
      return {
        kind: "response_incomplete",
        response,
        usage: response?.usage as ResponsesUsage | undefined,
        reason: typeof details?.reason === "string" ? details.reason : undefined,
      };
    }
    case "response.failed": {
      const response = event.response as Record<string, unknown> | undefined;
      const responseError = response?.error as Record<string, unknown> | undefined;
      const code = responseError?.code;
      return {
        kind: "response_failed",
        message: (responseError?.message as string) ?? "Response failed",
        code: typeof code === "string" ? code : undefined,
        usage: response?.usage as ResponsesUsage | undefined,
      };
    }
    case "error": {
      const rawError = event.error;
      const error = rawError && typeof rawError === "object" ? (rawError as Record<string, unknown>) : undefined;
      const code = error?.code ?? event.code;
      const message = error?.message ?? event.message ?? (typeof rawError === "string" ? rawError : undefined);
      return {
        kind: "provider_error",
        message: typeof message === "string" ? message : "OpenAI stream error",
        code: typeof code === "string" ? code : undefined,
      };
    }
    default:
      return undefined;
  }
}

function reduceResponsesAPIEvent(
  state: ResponsesAPIState,
  event: ResponsesAPIDecodedEvent,
  model: Model,
): ProviderEvent[] {
  switch (event.kind) {
    case "text_delta":
      return state.accumulator.appendTextDelta(event.delta);

    case "thinking_delta":
      return state.accumulator.appendThinkingDelta(event.delta);

    case "tool_call_start": {
      if (event.itemId) state.toolCallIdsByItemId.set(event.itemId, event.id);
      state.accumulator.upsertToolCall(event.id, { id: event.id, name: event.name, order: 0 });
      return [{ type: "tool_call_start", id: event.id, name: event.name }];
    }

    case "provider_web_call_start": {
      debugWebSearchPayload("start", event.item, model.provider);
      const providerToolUse = createProviderToolUseBlock(event.item, model.provider);
      if (!providerToolUse) return [];
      state.pendingProviderToolUses.set(providerToolUse.id, providerToolUse);
      state.accumulator.addContentBlock(providerToolUse);
      return [{ type: "content_block", block: providerToolUse }];
    }

    case "tool_call_args_delta": {
      const callId = event.itemId ? state.toolCallIdsByItemId.get(event.itemId) : undefined;
      return callId ? state.accumulator.appendToolArguments(callId, event.delta) : [];
    }

    case "reasoning_done": {
      const provider: "openai" | "chatgpt" = model.provider === "chatgpt" ? "chatgpt" : "openai";
      let providerState: { provider: "openai" | "chatgpt"; itemId: string; encryptedContent: string } | undefined;
      if (event.itemId && event.encryptedContent) {
        providerState = { provider, itemId: event.itemId, encryptedContent: event.encryptedContent };
      }
      return state.accumulator.flushThinking(event.summaryText, "prepend", providerState);
    }

    case "message_done": {
      return state.accumulator.acceptAuthoritativeMessage(event.blocks);
    }

    case "tool_call_done": {
      for (const [itemId, callId] of state.toolCallIdsByItemId) {
        if (callId === event.id) state.toolCallIdsByItemId.delete(itemId);
      }
      return state.accumulator.completeToolCall(event.id, {
        id: event.id,
        name: event.name,
        arguments: event.args,
        responsesItemType: event.name === CLIENT_TOOL_SEARCH_NAME ? event.responsesItemType : undefined,
        parseArguments: parseResponsesToolArguments,
      });
    }

    case "provider_web_call_done": {
      debugWebSearchPayload("done", event.item, model.provider);
      const toolUseId = getProviderToolUseId(event.item);
      if (!toolUseId) return [];
      if (!state.pendingProviderToolUses.has(toolUseId)) {
        const providerToolUse = createProviderToolUseBlock(event.item, model.provider);
        if (providerToolUse) {
          state.pendingProviderToolUses.set(toolUseId, providerToolUse);
          state.accumulator.addContentBlock(providerToolUse);
        }
      }
      const webSearchResult = createWebSearchResultBlock(event.item, toolUseId, model.provider);
      if (webSearchResult && webSearchResult.results.length > 0) {
        state.pendingWebSearchResults.set(toolUseId, webSearchResult);
        state.accumulator.addContentBlock(webSearchResult);
        return [{ type: "content_block", block: webSearchResult }];
      }
      const webFetchResult = createWebFetchResultBlock(event.item, toolUseId, model.provider);
      if (webFetchResult) {
        state.pendingWebFetchResults.set(toolUseId, webFetchResult);
        state.accumulator.addContentBlock(webFetchResult);
        return [{ type: "content_block", block: webFetchResult }];
      }
      return [];
    }

    case "response_completed":
      applyCompletedResponseFallbacks(state, event.response, model.provider);
      state.accumulator.setUsage(mapUsage(event.usage));
      state.accumulator.setStopReason(mapStopReason(event.status));
      return [];

    case "response_incomplete": {
      applyCompletedResponseFallbacks(state, event.response, model.provider);
      state.accumulator.setUsage(mapUsage(event.usage));
      if (event.reason === "max_output_tokens") {
        state.accumulator.setStopReason("max_tokens");
        return [];
      }
      const incompleteReason = event.reason ?? "unknown";
      const incompleteMessage = `Responses API response incomplete: ${incompleteReason}`;
      return [
        { type: "usage", usage: mapUsage(event.usage) },
        {
          type: "error",
          error: new ProviderError(incompleteMessage, {
            errorType: ProviderErrorType.Unknown,
            isRetryable: false,
            cause: Object.assign(new Error(incompleteMessage), { incompleteReason }),
          }),
        },
      ];
    }

    case "response_failed":
    case "provider_error": {
      const events: ProviderEvent[] = [];
      if (event.kind === "response_failed" && event.usage) {
        events.push({ type: "usage", usage: mapUsage(event.usage) });
      }
      return [
        ...events,
        {
          type: "error",
          error: classifyOpenAIFamilyError({ message: event.message, code: event.code }),
        },
      ];
    }
  }
}

function parseResponsesToolArguments(argumentsText: string): Record<string, unknown> {
  try {
    return JSON.parse(argumentsText) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function emitProviderEvents(stream: EventStream<ProviderEvent, ProviderResult>, events: ProviderEvent[]): void {
  for (const event of events) {
    stream.push(event);
  }
}

function extractReasoningSummaryText(summary: unknown): string {
  if (!Array.isArray(summary)) return "";
  return summary
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * Process OpenAI Responses API SSE events from an async iterable.
 * Works for both SDK streams (openai.ts) and raw-parsed objects (chatgpt.ts).
 * With `exchange`, pushes `exchange` snapshots at the first server event and at the first event
 * showing generation started (an output item, content part, or any delta, including reasoning that
 * stays encrypted until its item ends). `response.created` precedes prefill, so it is not generation.
 */
export async function handleResponsesAPIEvents(
  iter: AsyncIterable<Record<string, unknown>>,
  stream: EventStream<ProviderEvent, ProviderResult>,
  model: Model,
  signal?: AbortSignal,
  exchange?: Omit<ProviderExchange, "firstEventAt" | "firstTokenAt">,
): Promise<void> {
  const state = createResponsesAPIState();
  let terminalState: "success" | "error" | undefined;
  const progress: ProviderExchange | undefined = exchange && { ...exchange };

  for await (const event of iter) {
    if (signal?.aborted) {
      state.accumulator.abort();
      break;
    }
    if (progress && progress.firstTokenAt === undefined) {
      const now = Date.now();
      const type = typeof event.type === "string" ? event.type : "";
      const firstEvent = progress.firstEventAt === undefined;
      const generating =
        type === "response.output_item.added" ||
        type === "response.content_part.added" ||
        type === "response.reasoning_summary_part.added" ||
        type.endsWith(".delta");
      if (firstEvent) progress.firstEventAt = now;
      if (generating) progress.firstTokenAt = now;
      if (firstEvent || generating) stream.push({ type: "exchange", exchange: { ...progress } });
    }
    const decodedEvent = decodeResponsesAPIEvent(event);
    if (!decodedEvent) continue;
    if (decodedEvent.kind === "response_completed" || decodedEvent.kind === "response_incomplete") {
      terminalState = "success";
    } else if (decodedEvent.kind === "response_failed" || decodedEvent.kind === "provider_error") {
      terminalState = "error";
    }
    const emittedEvents = reduceResponsesAPIEvent(state, decodedEvent, model);
    emitProviderEvents(stream, emittedEvents);
    if (emittedEvents.some((providerEvent) => providerEvent.type === "error")) {
      state.accumulator.abort();
      return;
    }
  }

  if (signal?.aborted) return;

  if (!terminalState) {
    state.accumulator.abort();
    stream.push({
      type: "error",
      error: new ProviderError("stream closed before a terminal response event", ProviderErrorType.Network, true),
    });
    return;
  }

  if (terminalState === "error") return;

  const finalization = state.accumulator.finalize({
    model,
    finalizePendingTools: false,
    flushThinking: false,
  });
  if (finalization) emitProviderEvents(stream, finalization.events);
}
