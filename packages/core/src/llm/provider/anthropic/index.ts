// @summary Anthropic provider stream orchestration, thinking policy, final mapping, and error classification
import Anthropic from "@anthropic-ai/sdk";
import { createLogger } from "@diligent/logging";
import { EventStream } from "../../../event-stream";
import type { AssistantMessage, ContentBlock, StopReason, Usage } from "../../../types";
import { isNetworkError } from "../../errors";
import { classifyProviderHttpError } from "../../provider-errors";
import type { Model, ProviderEvent, ProviderResult, StreamContext, StreamFunction, StreamOptions } from "../../types";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE, ProviderError, ProviderErrorReason, ProviderErrorType } from "../../types";
import { PROVIDER_RESPONSE_HEADER_TIMEOUT_MS } from "../timeouts";
import { ANTHROPIC_FILES_BETA, getAnthropicImageFiles, isFileSourceRejection } from "./image-files";
import { convertMessages } from "./messages";
import { anthropicApiKeyHeaders, toAnthropicBlocks } from "./request";
import {
  convertTools,
  createProviderToolUseBlock,
  createWebFetchResultBlock,
  createWebSearchResultBlock,
} from "./web-tools";

export {
  appendAnthropicConvertedMessage,
  applyAnthropicLastUserCacheBreakpoint,
  buildAnthropicCompactionPrefix,
  type ConvertedAnthropicMessage,
  convertAnthropicMessage,
  convertMessages,
} from "./messages";
export { createAnthropicNativeCompaction } from "./native-compaction";
export { convertTools } from "./web-tools";

const anthropicLogger = createLogger({ scope: "llm:anthropic" });

/** Exposes the same SDK class used by this provider to optional instrumentation. */
export function getAnthropicInstrumentationTarget() {
  return Anthropic;
}

type TextBlock = Extract<ContentBlock, { type: "text" }>;
type TextCitation = NonNullable<TextBlock["citations"]>[number];
// The installed SDK types do not yet expose the documented `block_binding` thinking field.
type ThinkingConfigWithBinding = Anthropic.ThinkingConfigParam & {
  block_binding?: { prefix_mismatch_behavior: "drop_block" };
};

export function createAnthropicStream(apiKey?: string, baseUrl?: string): StreamFunction {
  const resolvedApiKey = resolveAnthropicApiKey(apiKey);
  const resolvedSdkBaseUrl = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const debugEndpoint = `${resolvedSdkBaseUrl.replace(/\/+$/, "")}/v1/messages`;
  const client = new Anthropic({
    apiKey: resolvedApiKey,
    baseURL: resolvedSdkBaseUrl,
    defaultHeaders: anthropicApiKeyHeaders(resolvedApiKey),
    timeout: PROVIDER_RESPONSE_HEADER_TIMEOUT_MS,
    maxRetries: 0,
  });
  const imageFiles = getAnthropicImageFiles(resolvedApiKey, resolvedSdkBaseUrl);

  return (model: Model, context: StreamContext, options: StreamOptions): EventStream<ProviderEvent, ProviderResult> => {
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return { message: event.message };
        throw (event as { type: "error"; error: Error }).error;
      },
    );

    if (options.signal) stream.attachSignal(options.signal);

    const work = (async () => {
      try {
        const maxTokens = options.maxTokens ?? model.maxOutputTokens;
        const effort = options.effort ?? "medium";
        // These models bind replayed thinking to its prefix. Request server-side dropping after edits.
        // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
        const usesThinkingBindingControls =
          model.modelId === "claude-fable-5-2" ||
          model.modelId === "claude-fable-5-1" ||
          model.modelId === "claude-opus-5-5" ||
          model.modelId === "claude-sonnet-5-5" ||
          model.modelId === "claude-haiku-5-5";

        // API version 2026-10-21 rejects temperature, top_p, and top_k with a 400, so options.temperature is not sent.
        let thinkingConfig: Record<string, unknown> = {};
        if (model.supportsThinking) {
          if (model.supportsAdaptiveThinking) {
            thinkingConfig = {
              thinking: {
                type: "adaptive",
                display: "summarized",
                ...(usesThinkingBindingControls && { block_binding: { prefix_mismatch_behavior: "drop_block" } }),
              } as ThinkingConfigWithBinding,
              output_config: { effort: effort === "xhigh" && !model.supportsXhighEffort ? "max" : effort },
            };
          } else {
            const budgets = model.thinkingBudgets;
            if (!budgets) {
              throw new Error(`Anthropic model ${model.modelId} does not define thinking budgets`);
            }
            const budgetKey: keyof typeof budgets = effort === "xhigh" ? "max" : effort;
            const budgetTokens = budgets[budgetKey];
            if (budgetTokens < 1_024) {
              throw new Error(`Anthropic thinking budget ${budgetTokens} must be at least 1024 tokens`);
            }
            if (budgetTokens >= maxTokens) {
              throw new Error(`Anthropic thinking budget ${budgetTokens} must be less than max_tokens ${maxTokens}`);
            }
            thinkingConfig = {
              thinking: {
                type: "enabled",
                budget_tokens: budgetTokens,
                display: "summarized",
              } as ThinkingConfigWithBinding,
            };
          }
        }

        const systemBlocks = toAnthropicBlocks(context.systemPrompt);
        const tools = convertTools(context.tools);
        const convertedMessages = await convertMessages(
          context.messages,
          context.compactionSummary,
          context.localImageLoader,
          tools,
        );
        let referenced = { messages: convertedMessages, usesFiles: false };
        if (imageFiles) referenced = await imageFiles.reference(convertedMessages);

        // Track active tool call for delta routing
        let activeToolId: string | undefined;
        let emitted = false;
        const emit = (event: ProviderEvent) => {
          emitted = true;
          stream.push(event);
        };

        const send = (messages: Anthropic.MessageParam[], usesFiles: boolean): Promise<Anthropic.Message> => {
          const betas = [
            ...(usesThinkingBindingControls ? ["thinking-binding-controls-2026-08-01"] : []),
            ...(usesFiles ? [ANTHROPIC_FILES_BETA] : []),
          ];
          const requestParams = {
            model: model.modelId,
            max_tokens: maxTokens,
            system: systemBlocks,
            messages,
            ...(tools.length > 0 && { tools }),
            ...thinkingConfig,
          } as Anthropic.MessageCreateParams;

          if (process.env.ANTHROPIC_DEBUG_REQUEST === "1") {
            anthropicLogger.error("request_endpoint", {
              message: `[anthropic.endpoint] ${debugEndpoint}`,
              fields: { endpoint: debugEndpoint },
            });
            anthropicLogger.error("request_payload", {
              message: `[anthropic.request] ${JSON.stringify(requestParams, null, 2)}`,
            });
          }

          const sdkStream = client.messages.stream(requestParams, {
            ...(options.signal && { signal: options.signal }),
            ...(betas.length > 0 && { headers: { "anthropic-beta": betas.join(",") } }),
          });

          sdkStream.on("text", (textDelta) => {
            emit({ type: "text_delta", delta: textDelta });
          });

          sdkStream.on("thinking", (thinkingDelta) => {
            emit({ type: "thinking_delta", delta: thinkingDelta });
          });

          sdkStream.on("inputJson", (partialJson) => {
            if (activeToolId) {
              emit({
                type: "tool_call_delta",
                id: activeToolId,
                delta: partialJson,
              });
            }
          });

          sdkStream.on("contentBlock", (block) => {
            if (block.type === "text") {
              emit({ type: "text_end", text: block.text });
            } else if (block.type === "thinking") {
              emit({ type: "thinking_end", thinking: block.thinking });
            } else if (block.type === "server_tool_use") {
              const providerToolUse = createProviderToolUseBlock(block);
              if (providerToolUse) {
                emit({ type: "content_block", block: providerToolUse });
              }
            } else if (block.type === "tool_use") {
              emit({
                type: "tool_call_end",
                id: block.id,
                name: block.name,
                input: block.input as Record<string, unknown>,
              });
              activeToolId = undefined;
            } else if (block.type === "web_search_tool_result") {
              const webSearchResult = createWebSearchResultBlock(block);
              if (webSearchResult) {
                emit({ type: "content_block", block: webSearchResult });
              }
            } else if (block.type === "web_fetch_tool_result") {
              const webFetchResult = createWebFetchResultBlock(block);
              if (webFetchResult) {
                emit({ type: "content_block", block: webFetchResult });
              }
            }
          });

          sdkStream.on("streamEvent", (event) => {
            if (event.type === "content_block_start") {
              if (event.content_block.type === "tool_use") {
                activeToolId = event.content_block.id;
                emit({
                  type: "tool_call_start",
                  id: event.content_block.id,
                  name: event.content_block.name,
                });
              } else if (event.content_block.type === "server_tool_use") {
                activeToolId = undefined;
                const providerToolUse = createProviderToolUseBlock(event.content_block);
                if (providerToolUse) {
                  emit({ type: "content_block", block: providerToolUse });
                }
              }
            }
          });

          return sdkStream.finalMessage();
        };

        stream.push({ type: "start" });

        let finalMessage: Anthropic.Message;
        try {
          finalMessage = await send(referenced.messages, referenced.usesFiles);
        } catch (err) {
          if (
            !imageFiles ||
            !referenced.usesFiles ||
            emitted ||
            !(err instanceof Anthropic.APIError) ||
            !isFileSourceRejection(err.status)
          ) {
            throw err;
          }
          // Only an inline success proves the file references caused the rejection.
          finalMessage = await send(convertedMessages, false);
          imageFiles.disable(err.message);
        }

        const assistantMessage = mapToAssistantMessage(finalMessage, model);
        stream.push({
          type: "usage",
          usage: assistantMessage.usage,
        });
        if (finalMessage.stop_reason === "model_context_window_exceeded") {
          stream.push({
            type: "error",
            error: new ProviderError(CONTEXT_OVERFLOW_ERROR_MESSAGE, {
              errorType: ProviderErrorType.ContextOverflow,
              isRetryable: false,
              reason: ProviderErrorReason.ContextWindowExceeded,
            }),
          });
          return;
        }
        stream.push({
          type: "done",
          stopReason: assistantMessage.stopReason,
          message: assistantMessage,
        });
      } catch (err) {
        stream.push({
          type: "error",
          error: classifyAnthropicError(err),
        });
      }
    })();
    stream.setInnerWork(work);

    return stream;
  };
}

function mapTextCitations(citations: Anthropic.TextCitation[] | null | undefined): TextCitation[] | undefined {
  if (!citations || citations.length === 0) return undefined;
  const mapped: TextCitation[] = [];
  for (const citation of citations) {
    if (citation.type === "web_search_result_location") {
      mapped.push({
        type: "web_search_result_location",
        url: citation.url,
        ...(citation.title != null ? { title: citation.title } : {}),
        ...(citation.encrypted_index ? { encryptedIndex: citation.encrypted_index } : {}),
        ...(citation.cited_text ? { citedText: citation.cited_text } : {}),
      });
    } else if (citation.type === "char_location") {
      mapped.push({
        type: "char_location",
        documentIndex: citation.document_index,
        ...(citation.document_title != null ? { documentTitle: citation.document_title } : {}),
        startCharIndex: citation.start_char_index,
        endCharIndex: citation.end_char_index,
        ...(citation.cited_text ? { citedText: citation.cited_text } : {}),
      });
    }
  }
  return mapped.length > 0 ? mapped : undefined;
}

function mapToAssistantMessage(msg: Anthropic.Message, model: Model): AssistantMessage {
  const toolSearchBlocks: NonNullable<AssistantMessage["providerState"]>["toolSearchBlocks"] = [];
  const content: ContentBlock[] = [];
  for (const block of msg.content) {
    if (block.type === "tool_search_tool_result") {
      toolSearchBlocks.push({ index: content.length, block });
      continue;
    }
    if (
      block.type === "server_tool_use" &&
      (block.name === "tool_search_tool_bm25" || block.name === "tool_search_tool_regex")
    ) {
      toolSearchBlocks.push({
        index: content.length,
        block: {
          ...block,
          name: block.name,
          input: isRecord(block.input) ? block.input : {},
        },
      });
      continue;
    }
    content.push(mapContentBlock(block));
  }

  const usage: Usage = {
    inputTokens: msg.usage.input_tokens,
    outputTokens: msg.usage.output_tokens,
    cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
  };

  const stopReason = mapStopReason(msg.stop_reason);

  const message: AssistantMessage = {
    role: "assistant",
    content,
    model,
    usage,
    stopReason,
    timestamp: Date.now(),
  };
  if (toolSearchBlocks.length > 0) {
    message.providerState = {
      provider: "anthropic",
      toolSearchBlocks,
      ...(msg.stop_reason === "pause_turn" ? { paused: true } : {}),
    };
  }
  return message;
}

function mapContentBlock(block: Anthropic.ContentBlock): ContentBlock {
  if (block.type === "text") {
    const citations = mapTextCitations(block.citations);
    return {
      type: "text",
      text: block.text,
      ...(citations ? { citations } : {}),
    };
  } else if (block.type === "tool_use") {
    return {
      type: "tool_call",
      id: block.id,
      name: block.name,
      input: block.input as Record<string, unknown>,
    };
  } else if (block.type === "thinking") {
    return {
      type: "thinking",
      thinking: block.thinking,
      signature: block.signature,
    };
  } else if (block.type === "server_tool_use") {
    return createProviderToolUseBlock(block) ?? { type: "text", text: "" };
  } else if (block.type === "web_search_tool_result") {
    return createWebSearchResultBlock(block) ?? { type: "text", text: "" };
  } else if (block.type === "web_fetch_tool_result") {
    return createWebFetchResultBlock(block) ?? { type: "text", text: "" };
  }
  return { type: "text", text: "" };
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
      return "end_turn";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "compaction":
      return "end_turn";
    case "stop_sequence":
    case "pause_turn":
      // Direct server-tool pauses are terminal in Diligent until product policy opts
      // into provider-managed automatic continuation.
      return "end_turn";
    case "refusal":
      return "error";
    default:
      return "end_turn";
  }
}

// TODO: Track actual inputTokens for proactive compaction (D-compact)
export function classifyAnthropicError(err: unknown): ProviderError {
  // SDK connection and timeout errors extend APIError but carry no HTTP status.
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError(err.message, { errorType: ProviderErrorType.Network, isRetryable: true, cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status;
    if (status === 400 && err.message.includes("context length")) {
      return new ProviderError(CONTEXT_OVERFLOW_ERROR_MESSAGE, {
        errorType: ProviderErrorType.ContextOverflow,
        isRetryable: false,
        statusCode: status,
        cause: err,
        reason: ProviderErrorReason.ContextWindowExceeded,
      });
    }
    const httpError = classifyProviderHttpError({
      message: err.message,
      status,
      cause: err,
      retryAfterMs: parseRetryAfter(err.headers),
    });
    if (httpError) return httpError;
    return new ProviderError(err.message, ProviderErrorType.Unknown, false, undefined, status, err);
  }
  if (isNetworkError(err)) {
    return new ProviderError(String(err), ProviderErrorType.Network, true);
  }
  return new ProviderError(
    err instanceof Error ? err.message : String(err),
    ProviderErrorType.Unknown,
    false,
    undefined,
    undefined,
    err instanceof Error ? err : undefined,
  );
}

function parseRetryAfter(headers?: Headers | Record<string, string | null | undefined>): number | undefined {
  if (!headers) return undefined;

  const getHeader = (name: string): string | undefined => {
    if (headers instanceof Headers) {
      return headers.get(name) ?? undefined;
    }
    const value = headers[name];
    return typeof value === "string" ? value : undefined;
  };

  const ms = getHeader("retry-after-ms");
  if (ms) {
    const parsedMs = Number.parseInt(ms, 10);
    if (Number.isFinite(parsedMs)) return parsedMs;
  }

  const s = getHeader("retry-after");
  if (s) {
    const parsedSeconds = Number.parseInt(s, 10);
    if (Number.isFinite(parsedSeconds)) return parsedSeconds * 1000;
  }

  return undefined;
}

function resolveAnthropicApiKey(apiKey?: string): string {
  const resolved = apiKey?.trim() || process.env.ANTHROPIC_API_KEY?.trim();
  if (resolved) return resolved;
  throw new Error("Anthropic API key is required. Set ANTHROPIC_API_KEY or pass apiKey to createAnthropicStream().");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
