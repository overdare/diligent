// @summary Responses API message conversion, tool building, and request body construction for OpenAI-format providers
import type { ResponseInputItem, ResponseInputMessageContentList } from "openai/resources/responses/responses";
import type { Message, StopReason, ToolCallBlock, ToolResultMessage, Usage } from "../../../types";
import { type LocalImageLoader, materializeUserContentBlocks } from "../../image-io";
import { isToolSearchResult, toolSearchResultItems } from "../../tool-search-output";
import {
  CLIENT_TOOL_SEARCH_NAME,
  type ClientToolSearchDefinition,
  type ProviderBuiltinToolDefinition,
  type ProviderName,
  type ThinkingEffort,
  type ToolDefinition,
} from "../../types";
import { openAICompactionStateToInputItems } from "./compaction-state";
import { buildFunctionTool, normalizeResponsesToolSchema, type OpenAIFunctionTool } from "./tool-schema";
import type { HostedVideoInputs } from "./video";

// OpenAI vision `detail`: "low" = fixed 512px (~85 tokens), "high" = tiled, "auto" = server picks by size.
export type OpenAIImageDetail = "auto" | "low" | "high";

function appendVideoReferences(
  content: ResponseInputMessageContentList,
  ids: readonly string[],
  provider?: "openai" | "chatgpt",
) {
  for (const file_id of ids) {
    if (provider === "chatgpt") {
      content.push({
        type: "input_text",
        text: `Attached video: ${file_id}. Inspect it with video_view. Do not open the local path.`,
      });
      continue;
    }
    // The pinned SDK predates hosted video parts. Keep the wire extension at this boundary.
    const reference = { type: "input_video_reference", execution: "server", file_id } as const;
    content.push(reference as unknown as ResponseInputMessageContentList[number]);
  }
}

export async function convertMessages(
  messages: Message[],
  imageDetail: OpenAIImageDetail = "auto",
  localImageLoader?: LocalImageLoader,
  provider?: "openai" | "chatgpt",
  hasNamedFunction = false,
  videos?: HostedVideoInputs,
): Promise<ResponseInputItem[]> {
  const result: ResponseInputItem[] = [];
  const pendingCalls = new Map<string, { idx: number; kind: "function" | "tool_search" }>();

  // Compaction can replace the original message mid-turn. Restore only its ephemeral
  // attachments after the checkpoint, never the old prompt or an upload capability.
  if (videos?.size) {
    for (const [message, ids] of videos) {
      if (messages.includes(message)) continue;
      const content: ResponseInputMessageContentList = [];
      appendVideoReferences(content, ids, provider);
      result.push({ type: "message", role: "user", content });
    }
  }

  const searchResults = new Map<string, ToolResultMessage>();
  for (const msg of messages) {
    if (msg.role === "tool_result" && msg.toolName === CLIENT_TOOL_SEARCH_NAME) searchResults.set(msg.toolCallId, msg);
  }

  for (const msg of messages) {
    if (msg.role === "user") {
      const content: ResponseInputMessageContentList = [];
      if (typeof msg.content === "string") {
        content.push({ type: "input_text", text: msg.content });
      } else {
        const blocks = await materializeUserContentBlocks(msg.content, { loader: localImageLoader });
        for (const block of blocks) {
          if (block.type === "text") {
            content.push({ type: "input_text", text: block.text });
          } else if (block.type === "image") {
            content.push({
              type: "input_image",
              image_url: `data:${block.source.media_type};base64,${block.source.data}`,
              detail: imageDetail,
            });
          }
        }
      }
      const ids = videos?.get(msg);
      if (ids) appendVideoReferences(content, ids, provider);
      result.push({ type: "message", role: "user", content });
    } else if (msg.role === "assistant") {
      for (const item of assistantMessageToResponseItems(msg, provider, searchResults, hasNamedFunction)) {
        if ((item.type === "function_call" || item.type === "tool_search_call") && typeof item.call_id === "string") {
          pendingCalls.set(item.call_id, {
            idx: result.length,
            kind: item.type === "tool_search_call" ? "tool_search" : "function",
          });
        }
        result.push(item);
      }
    } else if (msg.role === "tool_result") {
      const call = pendingCalls.get(msg.toolCallId);
      pendingCalls.delete(msg.toolCallId);
      if (call ? call.kind === "tool_search" : isToolSearchResult(msg, hasNamedFunction)) {
        result.push(...toolSearchResultItems(msg.toolCallId, msg, provider));
      } else {
        result.push({
          type: "function_call_output",
          call_id: msg.toolCallId,
          output: msg.output,
        });
      }
      // OpenAI's function_call_output is text-only; attach any image content
      // as a follow-up user message so the model can actually see it.
      if (msg.outputImages && msg.outputImages.length > 0) {
        const imageContent: ResponseInputMessageContentList = msg.outputImages.map((img) => ({
          type: "input_image",
          image_url: `data:${img.source.media_type};base64,${img.source.data}`,
          detail: imageDetail,
        }));
        result.push({ type: "message", role: "user", content: imageContent });
      }
    }
  }

  if (pendingCalls.size > 0) {
    // Insert from the end so replay repairs keep their original call positions.
    const missing = [...pendingCalls.entries()].sort(([, a], [, b]) => b.idx - a.idx);
    for (const [callId, entry] of missing) {
      if (entry.kind === "tool_search") {
        result.splice(entry.idx + 1, 0, ...toolSearchResultItems(callId, undefined, provider));
      } else {
        result.splice(entry.idx + 1, 0, { type: "function_call_output", call_id: callId, output: "(interrupted)" });
      }
    }
  }

  return result;
}

function isSearchCall(
  block: ToolCallBlock,
  source: ProviderName,
  result: ToolResultMessage | undefined,
  hasNamedFunction: boolean,
): boolean {
  if (block.responsesItemType) return block.responsesItemType === "tool_search_call";
  if (block.name !== CLIENT_TOOL_SEARCH_NAME) return false;
  if (result?.responsesItemType || result?.loadedTools !== undefined) return isToolSearchResult(result);
  if (source !== "openai" && source !== "chatgpt") return false;
  return result ? isToolSearchResult(result, hasNamedFunction) : !hasNamedFunction;
}

/** Responses input items that replay one assistant message; `convertMessages` uses the same mapping. */
export function assistantMessageToResponseItems(
  message: Extract<Message, { role: "assistant" }>,
  provider?: "openai" | "chatgpt",
  searchResults?: ReadonlyMap<string, ToolResultMessage>,
  hasNamedFunction = false,
): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];
  for (const block of message.content) {
    if (block.type === "thinking") {
      const providerState = block.providerState;
      if (providerState && providerState.provider === provider) {
        items.push({
          type: "reasoning",
          id: providerState.itemId,
          encrypted_content: providerState.encryptedContent,
          summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [],
        });
      }
    } else if (block.type === "text") {
      items.push({ role: "assistant", content: block.text });
    } else if (block.type === "tool_call") {
      if (isSearchCall(block, message.model.provider, searchResults?.get(block.id), hasNamedFunction)) {
        items.push({
          type: "tool_search_call",
          call_id: block.id,
          execution: "client",
          arguments: block.input,
        });
      } else {
        items.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      }
    }
  }
  return items;
}

export async function toResponseInputItems(input: {
  messages: Message[];
  videos?: HostedVideoInputs;
  tools?: ToolDefinition[];
  compactionSummary?: Record<string, unknown>;
  imageDetail?: OpenAIImageDetail;
  localImageLoader?: LocalImageLoader;
  provider?: "openai" | "chatgpt";
}): Promise<ResponseInputItem[]> {
  const convertedMessages = await convertMessages(
    input.messages,
    input.imageDetail,
    input.localImageLoader,
    input.provider,
    input.tools?.some((tool) => tool.kind === "function" && tool.name === CLIENT_TOOL_SEARCH_NAME),
    input.videos,
  );
  if (input.compactionSummary) {
    const compactedInput = openAICompactionStateToInputItems(input.compactionSummary) as unknown as ResponseInputItem[];
    return [...compactedInput, ...convertedMessages];
  }
  return convertedMessages;
}

export function mapStopReason(status: string | undefined): StopReason {
  switch (status) {
    case "completed":
      return "end_turn";
    case "incomplete":
      return "max_tokens";
    case "failed":
      return "error";
    case "cancelled":
      return "aborted";
    default:
      return "end_turn";
  }
}

const RESPONSES_LITE_MODEL_IDS = new Set([
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);

export function usesResponsesLite(modelId: string): boolean {
  return RESPONSES_LITE_MODEL_IDS.has(modelId);
}

/**
 * Convert a standard Responses request into the ChatGPT Codex Responses Lite shape.
 * Lite carries tool declarations and developer instructions as leading input items.
 */
export function toResponsesLiteRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  const { input, instructions, tools, reasoning, ...rest } = body;
  const inputItems = Array.isArray(input) ? input : [];
  const toolItems = Array.isArray(tools) ? tools : [];
  const reasoningOptions = reasoning && typeof reasoning === "object" ? (reasoning as Record<string, unknown>) : {};
  const prefix: Array<Record<string, unknown>> = [
    {
      type: "additional_tools",
      role: "developer",
      tools: toolItems,
    },
  ];

  if (typeof instructions === "string" && instructions.length > 0) {
    prefix.push({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: instructions }],
    });
  }

  return {
    ...rest,
    input: [...prefix, ...inputItems],
    reasoning: { ...reasoningOptions, context: "all_turns" },
    parallel_tool_calls: false,
  };
}

type OpenAIWebSearchTool = {
  type: "web_search";
  filters?: { allowed_domains?: string[] };
  search_context_size?: "low" | "medium" | "high";
  user_location?: {
    type: "approximate";
    city?: string;
    country?: string;
    region?: string;
    timezone?: string;
  };
};

type OpenAIClientToolSearchTool = {
  type: "tool_search";
  execution: "client";
  description: string;
  parameters: Record<string, unknown>;
};

export type OpenAIResponsesTool = OpenAIFunctionTool | OpenAIWebSearchTool | OpenAIClientToolSearchTool;

function mapContextSize(maxContentTokens?: number): OpenAIWebSearchTool["search_context_size"] {
  if (maxContentTokens === undefined) return undefined;
  if (maxContentTokens <= 2_000) return "low";
  if (maxContentTokens <= 8_000) return "medium";
  return "high";
}

function mergeWebSearchTools(tools: ProviderBuiltinToolDefinition[]): OpenAIWebSearchTool | undefined {
  if (tools.length === 0) return undefined;

  const allowedDomains = Array.from(
    new Set(tools.flatMap((tool) => tool.options?.allowedDomains ?? []).filter((value) => value.length > 0)),
  );
  const contextSizes = tools
    .map((tool) => mapContextSize(tool.options?.maxContentTokens))
    .filter((value): value is "low" | "medium" | "high" => value !== undefined);
  const userLocation = tools.map((tool) => tool.options?.userLocation).find((value) => value !== undefined);

  let contextSizeField:
    | { search_context_size: "high" }
    | { search_context_size: "medium" }
    | { search_context_size: "low" }
    | Record<string, never>;
  if (contextSizes.includes("high")) {
    contextSizeField = { search_context_size: "high" as const };
  } else if (contextSizes.includes("medium")) {
    contextSizeField = { search_context_size: "medium" as const };
  } else {
    contextSizeField = contextSizes.includes("low") ? { search_context_size: "low" as const } : {};
  }
  return {
    type: "web_search",
    ...(allowedDomains.length > 0 ? { filters: { allowed_domains: allowedDomains } } : {}),
    ...contextSizeField,
    ...(userLocation ? { user_location: userLocation } : {}),
  };
}

function buildClientToolSearchTool(tool: ClientToolSearchDefinition): OpenAIClientToolSearchTool {
  return {
    type: "tool_search",
    execution: "client",
    description: tool.description,
    parameters: normalizeResponsesToolSchema(tool.parameters),
  };
}

export function buildTools(tools: ToolDefinition[], strict?: boolean): OpenAIResponsesTool[] {
  const functionTools: OpenAIFunctionTool[] = tools.flatMap((tool) =>
    tool.kind === "function" ? [buildFunctionTool(tool, strict)] : [],
  );

  const clientToolSearchTools: OpenAIClientToolSearchTool[] = tools.flatMap((tool) =>
    tool.kind === "client_tool_search" ? [buildClientToolSearchTool(tool)] : [],
  );

  const webTool = mergeWebSearchTools(
    tools.filter((tool): tool is ProviderBuiltinToolDefinition => tool.kind === "provider_builtin"),
  );

  return [...functionTools, ...clientToolSearchTools, ...(webTool ? [webTool] : [])];
}

export async function buildResponsesRequestBody(input: {
  videos?: HostedVideoInputs;
  model: string;
  messages: Message[];
  compactionSummary?: Record<string, unknown>;
  systemInstructions?: string;
  tools?: ToolDefinition[];
  sessionId?: string;
  maxTokens?: number;
  temperature?: number;
  useReasoning?: boolean;
  effort?: ThinkingEffort;
  fastMode?: boolean;
  store?: boolean;
  enablePromptCaching?: boolean;
  strictTools?: boolean;
  imageDetail?: OpenAIImageDetail;
  localImageLoader?: LocalImageLoader;
  provider?: "openai" | "chatgpt";
}): Promise<Record<string, unknown>> {
  const usesCachedInstructions =
    input.model === "gpt-6.3-astra" || input.model === "gpt-6.2-astra" || input.model === "gpt-6.2-sol";
  const inputItems = await toResponseInputItems({
    videos: input.videos,
    messages: input.messages,
    tools: input.tools,
    compactionSummary: input.compactionSummary,
    imageDetail: input.imageDetail,
    localImageLoader: input.localImageLoader,
    provider: input.provider,
  });
  // GPT-6.2 and GPT-6.3 append top-level instructions after input; cache reusable instructions in the prefix.
  if (usesCachedInstructions && input.systemInstructions) {
    inputItems.unshift({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: input.systemInstructions }],
    });
  }
  const body: Record<string, unknown> = {
    model: input.model,
    stream: true,
    input: inputItems,
  };
  if (!usesCachedInstructions && input.systemInstructions) body.instructions = input.systemInstructions;
  if (input.fastMode !== undefined) body.service_tier = input.fastMode ? "priority" : "default";
  if (input.sessionId) body.prompt_cache_key = input.sessionId;
  if (input.enablePromptCaching) {
    if (usesResponsesLite(input.model)) {
      body.prompt_cache_options = { ttl: "30m" };
    } else {
      body.prompt_cache_retention = "24h";
    }
  }
  if (input.store !== undefined) body.store = input.store;
  if (input.tools && input.tools.length > 0) {
    body.tools = buildTools(input.tools, input.strictTools);
  }
  if (input.provider === "openai" && input.videos?.size) {
    const tools = Array.isArray(body.tools) ? body.tools : [];
    tools.push({ type: "video_read", execution: "server" });
    body.tools = tools;
  }
  if (input.maxTokens !== undefined) body.max_output_tokens = input.maxTokens;
  if (!usesCachedInstructions && input.temperature !== undefined) body.temperature = input.temperature;
  if (input.useReasoning && input.effort) {
    body.reasoning = { effort: input.effort, summary: "auto" };
    body.include = ["reasoning.encrypted_content"];
  }
  if (input.tools?.some((tool) => tool.kind === "provider_builtin")) {
    const existing = Array.isArray(body.include) ? body.include : [];
    body.include = [...new Set([...existing, "web_search_call.action.sources"])];
  }
  return body;
}

export function isContextOverflow(message: string): boolean {
  const patterns = [/maximum context length/i, /context_length_exceeded/i, /too many tokens/i, /exceeds the model/i];
  return patterns.some((p) => p.test(message));
}

export function mapUsage(
  usage:
    | {
        input_tokens: number;
        output_tokens: number;
        input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        output_tokens_details?: { reasoning_tokens?: number };
      }
    | undefined,
): Usage {
  const cachedTokens = usage?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWriteTokens = usage?.input_tokens_details?.cache_write_tokens ?? 0;
  const reasoningTokens = usage?.output_tokens_details?.reasoning_tokens;
  return {
    inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cachedTokens - cacheWriteTokens),
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: cachedTokens,
    cacheWriteTokens,
    ...(typeof reasoningTokens === "number" && { reasoningTokens }),
  };
}
