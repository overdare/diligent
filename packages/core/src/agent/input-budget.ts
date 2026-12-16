// @summary Limit provider-visible text without modifying the session transcript or splitting tool exchanges.

import { CHARS_PER_TOKEN, estimateTokens } from "../llm/tokens";
import type { Model, SystemSection, ToolDefinition } from "../llm/types";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE, ProviderError, ProviderErrorType, resolveMaxTokens } from "../llm/types";
import type { ToolOutputFileStore } from "../tool/executor";
import type { Message, UserMessage } from "../types";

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

/** The block index is -1 for string content. Offsets are UTF-16 code units. */
export interface InputPreview {
  message: UserMessage;
  blockIndex: number;
  chars: number;
}

export interface InputPreviewStore extends ToolOutputFileStore {
  record?(decisions: InputPreview[]): Promise<void>;
}

type TextPart = { index: number; blockIndex: number; text: string };

export class InputPreviews {
  private previews?: WeakMap<Message, UserMessage>;

  constructor(private readonly store?: InputPreviewStore) {}

  // Keep user-visible history intact and count exactly the previews sent on previous rounds.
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
    const edge = Math.min(2_048, Math.max(0, Math.floor((chars - marker.length - 6) / 2)));
    const head = text.slice(0, edge).replace(/[\uD800-\uDBFF]$/, "");
    const tail = text.slice(text.length - edge).replace(/^[\uDC00-\uDFFF]/, "");
    return `${head}\n\n[${marker}]\n\n${tail}`;
  }

  private replace(message: UserMessage, blockIndex: number, text: string): UserMessage {
    if (typeof message.content === "string") return { ...message, content: text };
    const content = message.content.slice();
    content[blockIndex] = { type: "text", text };
    return { ...message, content };
  }

  async restore(decisions: InputPreview[]): Promise<void> {
    for (const { message, blockIndex, chars } of decisions) {
      const block = typeof message.content === "string" ? message.content : message.content[blockIndex];
      if (typeof block !== "string" && block?.type !== "text") continue;
      const text = typeof block === "string" ? block : block.text;
      const preview = await this.preview(text, chars);
      this.previews ??= new WeakMap();
      this.previews.set(message, this.replace(this.previews.get(message) ?? message, blockIndex, preview));
    }
  }

  async fit(
    originals: Message[],
    model: Model,
    budget: number,
    options: { freshStart?: number; summarizing?: boolean; freshOnly?: boolean } = {},
  ): Promise<Message[]> {
    const messages = this.project(originals);
    let excess = (estimateTokens(messages, model.provider) - budget) * CHARS_PER_TOKEN;
    if (excess <= 0) return messages;

    const freshStart = options.freshStart ?? messages.length;
    const parts: TextPart[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role !== "user" || (options.freshOnly && index < freshStart)) continue;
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
    // Protect the longest possible cache prefix. Within the unsent suffix, prefer large pastes.
    parts.sort((a, b) => {
      if (a.index < freshStart || b.index < freshStart) return b.index - a.index || b.text.length - a.text.length;
      return b.text.length - a.text.length;
    });
    const fitted = messages.slice();
    const decisions: InputPreview[] = [];
    for (const part of parts) {
      if (part.text.length <= 128) continue;
      const message = fitted[part.index];
      const original = originals[part.index];
      if (message.role !== "user" || original.role !== "user") continue;
      const available = part.text.length - excess;
      const limit = Math.max(0, Math.floor(Math.min(part.text.length, budget) / 2));
      const chars = available > 0 ? Math.min(limit, available) : limit;
      const preview = await this.preview(part.text, chars);
      if (preview.length >= part.text.length) continue;
      fitted[part.index] = this.replace(message, part.blockIndex, preview);
      decisions.push({ message: original, blockIndex: part.blockIndex, chars });
      excess -= part.text.length - preview.length;
      if (excess <= 0) break;
    }
    // Summarizing must not change the sampling prefix if the checkpoint is rejected.
    if (options.summarizing) return fitted;
    if (excess > 0) {
      if (options.freshOnly) return messages;
      throw new ProviderError(CONTEXT_OVERFLOW_ERROR_MESSAGE, ProviderErrorType.ContextOverflow, false);
    }
    await this.store?.record?.(decisions);
    this.previews ??= new WeakMap();
    for (const [index, message] of fitted.entries()) {
      if (message !== messages[index] && message.role === "user") this.previews.set(originals[index], message);
    }
    return fitted;
  }

  /** A dense paste can use closer to one token per character. Retry only with a changed request. */
  async recover(messages: Message[], model: Model, freshStart: number): Promise<boolean> {
    if (!this.store) return false;
    const budget = Math.floor(model.contextWindow / CHARS_PER_TOKEN);
    const current = this.project(messages);
    if (estimateTokens(current, model.provider) <= budget) return false;
    await this.fit(messages, model, budget, { freshStart });
    return true;
  }
}
