// @summary Forwards the parent session's latest user message content into child agents
import type { ContentBlock, Message, UserMessage } from "@diligent/core/message-contract";

export const FORWARDED_PARENT_CONTEXT_LABEL =
  "Forwarded from the parent session's latest user message (reference context only; the parent brief below defines your task):";
export const FORWARDED_PARENT_STEERING_CONTEXT_LABEL =
  "Forwarded from the parent session's latest user message (reference context only; the parent steering message below defines your task):";
export const SPAWN_BRIEF_LABEL = "Parent spawn brief (defines your task):";
export const STEERING_MESSAGE_LABEL = "Parent steering message (defines your task):";

/** Find the latest user-authored message in a session context. */
export function findLatestUserMessage(messages: readonly Message[]): UserMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "user") return message;
  }
  return undefined;
}

/** Copy the parent user message blocks verbatim, preserving local image paths and metadata. */
export function forwardableUserBlocks(message: UserMessage | undefined): ContentBlock[] {
  if (!message) return [];
  if (typeof message.content === "string") {
    return message.content.length > 0 ? [{ type: "text", text: message.content }] : [];
  }
  return message.content.map((block) => ({ ...block }));
}

/**
 * Prefix a child-directed text with the parent's latest user message blocks.
 * Returns the text alone when there is no parent message or it has no blocks.
 */
export function withForwardedUserContent(
  parentMessage: UserMessage | undefined,
  trailingText: string,
  label: string,
): { content: UserMessage["content"]; forwardedTimestamp?: number } {
  const blocks = forwardableUserBlocks(parentMessage);
  if (!parentMessage || blocks.length === 0) {
    return { content: trailingText };
  }
  return {
    content: [
      { type: "text", text: FORWARDED_PARENT_CONTEXT_LABEL },
      ...blocks,
      { type: "text", text: `${label}\n\n${trailingText}` },
    ],
    forwardedTimestamp: parentMessage.timestamp,
  };
}
