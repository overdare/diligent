// @summary Limit provider-visible text without modifying the session transcript or splitting tool exchanges.

import { CHARS_PER_TOKEN, estimateTokens } from "../llm/tokens";
import type { Model, SystemSection, ToolDefinition } from "../llm/types";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE, ProviderError, ProviderErrorType, resolveMaxTokens } from "../llm/types";
import type { ToolOutputFileStore } from "../tool/executor";
import type { Message } from "../types";

export function checkpointTokens(summary?: Record<string, unknown>): number {
  return summary ? Math.ceil(JSON.stringify(summary).length / CHARS_PER_TOKEN) : 0;
}

/** Unlike the proactive compaction threshold, this reserves the actual requested output allowance. */
export function inputBudget(model: Model, system: SystemSection[], tools?: ToolDefinition[]): number {
  let chars = 0;
  for (const section of system) chars += section.content.length;
  if (tools?.length) chars += JSON.stringify(tools).length;
  return model.contextWindow - resolveMaxTokens(model) - Math.ceil(chars / CHARS_PER_TOKEN);
}

type TextPart = { index: number; blockIndex: number; text: string };

/** Scope temp-file references to this agent and let them expire with their original message/block. */
export class InputPreviews {
  private previews?: WeakMap<Message, Message>;

  constructor(private readonly store?: ToolOutputFileStore) {}

  // The original messages remain available to hooks and transcript consumers. Count the same previews
  // the provider saw on subsequent tool rounds, so a large paste alone cannot trigger repeated compaction.
  project(messages: Message[]): Message[] {
    if (!this.previews) return messages;
    let result = messages;
    for (const [index, message] of messages.entries()) {
      const preview = this.previews.get(message);
      if (!preview) continue;
      if (result === messages) result = messages.slice();
      result[index] = preview;
    }
    return result;
  }

  private async preview(text: string, chars: number): Promise<string> {
    let marker = "Input shortened to fit the context window; the middle is not visible.";
    if (this.store) {
      const path = await this.store.save(text);
      marker = `Input shortened to fit the context window. Read the full text in sections from ${path}.`;
    }
    // Preserve instructions on either side of a paste, without splitting UTF-16 surrogate pairs.
    const edge = Math.min(2_048, Math.max(0, Math.floor((chars - marker.length - 6) / 2)));
    const head = text.slice(0, edge).replace(/[\uD800-\uDBFF]$/, "");
    const tail = text.slice(text.length - edge).replace(/^[\uDC00-\uDFFF]/, "");
    return `${head}\n\n[${marker}]\n\n${tail}`;
  }

  async fit(originals: Message[], model: Model, budget: number, summarizing = false): Promise<Message[]> {
    const messages = this.project(originals);
    let excess = (estimateTokens(messages, model.provider) - budget) * CHARS_PER_TOKEN;
    if (excess <= 0) return messages;

    // Shorten the largest blocks first, not the most recent question or an entire multimodal message.
    const parts: TextPart[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role !== "user") continue;
      const original = originals[index];
      if (typeof message.content === "string") {
        if (message === original) parts.push({ index, blockIndex: -1, text: message.content });
      } else if (original.role === "user" && typeof original.content !== "string") {
        for (const [blockIndex, block] of message.content.entries()) {
          if (block.type === "text" && block === original.content[blockIndex]) {
            parts.push({ index, blockIndex, text: block.text });
          }
        }
      }
    }
    parts.sort((a, b) => b.text.length - a.text.length);
    const fitted = messages.slice();
    for (const part of parts) {
      if (part.text.length <= 128) break;
      const preview = await this.preview(part.text, Math.floor(Math.min(part.text.length, budget) / 2));
      if (preview.length >= part.text.length) continue;
      const message = fitted[part.index];
      if (message.role !== "user") continue;
      if (typeof message.content === "string") {
        fitted[part.index] = { ...message, content: preview };
      } else {
        const content = message.content.slice();
        content[part.blockIndex] = { type: "text", text: preview };
        fitted[part.index] = { ...message, content };
      }
      excess -= part.text.length - preview.length;
      if (excess <= 0) break;
    }
    // Let the summarizer apply its own tool-output caps and group-aware history trimming.
    if (excess > 0 && !summarizing) {
      // Never slice images, signed reasoning, tool pairs, or an opaque provider checkpoint.
      throw new ProviderError(CONTEXT_OVERFLOW_ERROR_MESSAGE, ProviderErrorType.ContextOverflow, false);
    }
    for (const [index, message] of fitted.entries()) {
      if (message === messages[index]) continue;
      this.previews ??= new WeakMap();
      this.previews.set(originals[index], message);
    }
    return fitted;
  }

  /** A dense paste can use closer to one token per character. Retry only with a changed request. */
  async recover(messages: Message[], model: Model): Promise<boolean> {
    if (!this.store) return false;
    const budget = Math.floor(model.contextWindow / CHARS_PER_TOKEN);
    const current = this.project(messages);
    if (estimateTokens(current, model.provider) <= budget) return false;
    await this.fit(messages, model, budget);
    return true;
  }
}
