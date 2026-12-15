// @summary Anthropic message conversion, replay filtering, coalescing, and cache breakpoints
import type Anthropic from "@anthropic-ai/sdk";
import type { ContentBlock, ImageBlock, Message } from "../../../types";
import { type LocalImageLoader, materializeUserContentBlocks } from "../../image-io";

type ProviderToolUseBlock = Extract<ContentBlock, { type: "provider_tool_use" }>;
type WebSearchResultBlock = Extract<ContentBlock, { type: "web_search_result" }>;
type WebFetchResultBlock = Extract<ContentBlock, { type: "web_fetch_result" }>;

export interface ConvertedAnthropicMessage {
  message: Anthropic.MessageParam;
  coalesceWithPreviousUser: boolean;
}

export async function convertMessages(
  messages: Message[],
  compactionSummary?: Record<string, unknown>,
  localImageLoader?: LocalImageLoader,
  tools?: Anthropic.MessageCreateParams["tools"],
): Promise<Anthropic.MessageParam[]> {
  const availableTools = tools && new Set(tools.filter((tool) => "name" in tool).map((tool) => tool.name));
  let result = buildAnthropicCompactionPrefix(compactionSummary);
  const openPausedMessages = new Set<Anthropic.MessageParam>();

  for (const message of messages) {
    const converted = await convertAnthropicMessage(message, localImageLoader, availableTools);
    if (
      message.role === "assistant" &&
      message.providerState?.provider === "anthropic" &&
      message.providerState.paused
    ) {
      openPausedMessages.add(converted.message);
    } else if (message.role !== "tool_result") {
      openPausedMessages.clear();
    }
    result = appendAnthropicConvertedMessage(result, converted);
  }

  return applyAnthropicLastUserCacheBreakpoint(dropUnresolvedServerToolUses(result, openPausedMessages));
}

/**
 * Anthropic accepts a server_tool_use without its result block only while that assistant turn is still open:
 * as the final message (pause_turn) or followed solely by client tool_result blocks (the API then runs the
 * deferred call). Once a later turn ends it, every request fails with a 400, so replay drops the call.
 */
function dropUnresolvedServerToolUses(
  messages: Anthropic.MessageParam[],
  openPausedMessages: Set<Anthropic.MessageParam>,
): Anthropic.MessageParam[] {
  const resolvedIds = new Set<string>();
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (
        block.type === "web_search_tool_result" ||
        block.type === "web_fetch_tool_result" ||
        block.type === "tool_search_tool_result"
      ) {
        resolvedIds.add(block.tool_use_id);
      }
    }
  }

  let openTurnIndex = messages.length - 1;
  while (openTurnIndex >= 0 && isToolResultOnlyMessage(messages[openTurnIndex])) openTurnIndex--;

  const result: Anthropic.MessageParam[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "assistant" && Array.isArray(message.content) && message.content.length === 0) continue;
    if (
      message.role !== "assistant" ||
      typeof message.content === "string" ||
      index === openTurnIndex ||
      openPausedMessages.has(message)
    ) {
      result.push(message);
      continue;
    }
    const content = message.content.filter((block) => block.type !== "server_tool_use" || resolvedIds.has(block.id));
    if (content.length === message.content.length) {
      result.push(message);
    } else if (content.some((block) => block.type !== "thinking")) {
      result.push({ ...message, content });
    }
  }
  return result;
}

function isToolResultOnlyMessage(message: Anthropic.MessageParam): boolean {
  return (
    message.role === "user" &&
    typeof message.content !== "string" &&
    message.content.every((block) => block.type === "tool_result")
  );
}

export function buildAnthropicCompactionPrefix(compactionSummary?: Record<string, unknown>): Anthropic.MessageParam[] {
  if (!isRecord(compactionSummary) || compactionSummary.type !== "compaction") return [];
  const content = typeof compactionSummary.content === "string" ? compactionSummary.content.trim() : "";
  if (!content) return [];
  return [
    {
      role: "user",
      content: [{ type: "text", text: content }],
    },
  ];
}

export async function convertAnthropicMessage(
  message: Message,
  localImageLoader?: LocalImageLoader,
  availableTools?: ReadonlySet<string>,
): Promise<ConvertedAnthropicMessage> {
  if (message.role === "user") {
    let userBlocks: Anthropic.Messages.ContentBlockParam[];
    if (typeof message.content === "string") {
      userBlocks = [{ type: "text" as const, text: message.content }];
    } else {
      userBlocks = (
        await materializeUserContentBlocks(message.content, {
          loader: localImageLoader,
        })
      ).map(convertContentBlock);
    }
    return {
      message: { role: "user", content: userBlocks },
      coalesceWithPreviousUser: false,
    };
  }

  if (message.role === "assistant") {
    return {
      message: {
        role: "assistant",
        content: convertAssistantContent(message, availableTools),
      },
      coalesceWithPreviousUser: false,
    };
  }

  const toolResult: Anthropic.ToolResultBlockParam = {
    type: "tool_result",
    tool_use_id: message.toolCallId,
    content: message.isError && !message.output ? "Tool execution failed." : message.output,
    is_error: message.isError,
  };
  const content: Anthropic.ContentBlockParam[] = [toolResult];
  if (message.outputImages?.length) {
    const images = message.outputImages.map(convertImageBlock);
    if (message.isError) {
      // Anthropic accepts partial images alongside an error result, but not inside it.
      content.push({ type: "text", text: `Images from failed tool ${message.toolName} (${message.toolCallId}):` });
      content.push(...images);
    } else {
      toolResult.content = message.output ? [{ type: "text", text: message.output }, ...images] : images;
    }
  }
  return { message: { role: "user", content }, coalesceWithPreviousUser: true };
}

export function appendAnthropicConvertedMessage(
  messages: Anthropic.MessageParam[],
  converted: ConvertedAnthropicMessage,
): Anthropic.MessageParam[] {
  const last = messages[messages.length - 1];
  if (
    converted.coalesceWithPreviousUser &&
    last?.role === "user" &&
    Array.isArray(last.content) &&
    Array.isArray(converted.message.content)
  ) {
    const content = last.content.slice();
    const next = converted.message.content;
    const lastResult = content.findLastIndex((block) => block.type === "tool_result");
    // Parallel calls must all have their results before any captions or images.
    if (lastResult >= 0 && lastResult < content.length - 1 && next[0]?.type === "tool_result") {
      content.splice(lastResult + 1, 0, next[0]);
      content.push(...next.slice(1));
    } else {
      content.push(...next);
    }
    return [...messages.slice(0, -1), { ...last, content }];
  }
  return [...messages, converted.message];
}

export function applyAnthropicLastUserCacheBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user" || !Array.isArray(message.content) || message.content.length === 0) continue;
    const content = message.content;
    const lastBlock = content[content.length - 1] as unknown as Record<string, unknown>;
    return [
      ...messages.slice(0, index),
      {
        ...message,
        content: [
          ...content.slice(0, -1),
          {
            ...lastBlock,
            cache_control: { type: "ephemeral" },
          } as Anthropic.ContentBlockParam,
        ],
      },
      ...messages.slice(index + 1),
    ];
  }
  return messages;
}
export function ensureAnthropicCompactionConversationEndsWithUser(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }

  if (lastUserIndex === -1) {
    return [];
  }

  return messages.slice(0, lastUserIndex + 1);
}

function convertImageBlock(block: ImageBlock): Anthropic.ImageBlockParam {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: block.source.media_type as Anthropic.Base64ImageSource["media_type"],
      data: block.source.data,
    },
  };
}

function convertContentBlock(block: ContentBlock): Anthropic.ContentBlockParam {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "image":
      return convertImageBlock(block);
    case "local_image":
      throw new Error("local_image blocks must be materialized before Anthropic conversion");
    case "thinking":
      if (!block.signature) {
        throw new Error("Anthropic thinking blocks require signature");
      }
      return {
        type: "thinking",
        thinking: block.thinking,
        signature: block.signature,
      };
    case "tool_call":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.input,
      };
    default:
      throw new Error(`Unsupported content block for Anthropic conversion: ${block.type}`);
  }
}

function convertAssistantContent(
  message: Extract<Message, { role: "assistant" }>,
  availableTools?: ReadonlySet<string>,
): Anthropic.ContentBlockParam[] {
  const content: Anthropic.ContentBlockParam[] = [];
  const searchBlocks = message.providerState?.provider === "anthropic" ? message.providerState.toolSearchBlocks : [];
  for (let index = 0; index <= message.content.length; index++) {
    for (const entry of searchBlocks) {
      if (entry.index !== index) continue;
      const block = entry.block;
      if (
        availableTools &&
        block.type === "tool_search_tool_result" &&
        block.content.type === "tool_search_tool_search_result"
      ) {
        const tool_references = block.content.tool_references.filter((ref) => availableTools.has(ref.tool_name));
        content.push({ ...block, content: { ...block.content, tool_references } });
      } else {
        content.push(block);
      }
    }
    const block = message.content[index];
    if (!block) continue;
    const converted = convertAssistantContentBlock(block);
    if (converted) content.push(converted);
  }
  return content;
}

function convertAssistantContentBlock(block: ContentBlock): Anthropic.ContentBlockParam | undefined {
  switch (block.type) {
    case "provider_tool_use":
      return convertProviderToolUseBlock(block);
    case "web_search_result":
      return convertWebSearchResultBlock(block);
    case "web_fetch_result":
      return convertWebFetchResultBlock(block);
    case "thinking":
      // Thinking blocks from other providers never carry an Anthropic signature.
      // Replaying them verbatim after a model switch would make every future turn
      // in this thread fail with "thinking blocks require signature". Drop them
      // instead, matching how foreign provider_tool_use blocks are omitted.
      if (!block.signature) return undefined;
      return convertContentBlock(block);
    default:
      return convertContentBlock(block);
  }
}

function convertProviderToolUseBlock(block: ProviderToolUseBlock): Anthropic.ContentBlockParam | undefined {
  if (block.provider !== "anthropic") return undefined;
  return {
    type: "server_tool_use",
    id: block.id,
    name: block.name,
    input: block.input,
  } as Anthropic.ServerToolUseBlockParam;
}

function convertWebSearchResultBlock(block: WebSearchResultBlock): Anthropic.ContentBlockParam | undefined {
  if (block.provider !== "anthropic") return undefined;
  let resultContent:
    | Anthropic.Messages.WebSearchResultBlockParam[]
    | { type: "web_search_tool_result_error"; error_code: Anthropic.WebSearchToolResultErrorCode };
  if (block.error) {
    resultContent = {
      type: "web_search_tool_result_error",
      error_code: block.error.code as Anthropic.WebSearchToolResultErrorCode,
    };
  } else {
    resultContent = block.results.flatMap((result): Anthropic.WebSearchResultBlockParam[] => {
      if (!result.encryptedContent) return [];
      return [
        {
          type: "web_search_result",
          url: result.url,
          title: result.title ?? result.url,
          encrypted_content: result.encryptedContent,
          ...(result.pageAge ? { page_age: result.pageAge } : {}),
        },
      ];
    });
  }
  return {
    type: "web_search_tool_result",
    tool_use_id: block.toolUseId,
    caller: { type: "direct" },
    content: resultContent,
  } as Anthropic.WebSearchToolResultBlockParam;
}

function convertWebFetchResultBlock(block: WebFetchResultBlock): Anthropic.ContentBlockParam | undefined {
  if (block.provider !== "anthropic") return undefined;
  let content: Anthropic.WebFetchToolResultBlockParam["content"];
  if (block.error) {
    content = {
      type: "web_fetch_tool_result_error",
      error_code: block.error.code as Anthropic.WebFetchToolResultErrorCode,
    };
  } else {
    content = {
      type: "web_fetch_result",
      url: block.url,
      ...(block.retrievedAt ? { retrieved_at: block.retrievedAt } : {}),
      content: toAnthropicFetchDocument(block.document),
    };
  }
  return {
    type: "web_fetch_tool_result",
    tool_use_id: block.toolUseId,
    caller: { type: "direct" },
    content,
  } as Anthropic.WebFetchToolResultBlockParam;
}

function toAnthropicFetchDocument(document: WebFetchResultBlock["document"]): Anthropic.DocumentBlockParam {
  return {
    type: "document",
    source: {
      type: "text",
      media_type: "text/plain",
      data: document?.text ?? "",
    },
    ...(document?.title ? { title: document.title } : {}),
    ...(document?.citationsEnabled !== undefined ? { citations: { enabled: document.citationsEnabled } } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
