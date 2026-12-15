// @summary Token estimation utility — chars/4 heuristic (D038, matches pi-agent)

import type { Message } from "../types";
import { toolResultForModel } from "./model-messages";
import {
  buildGeminiFunctionDeclaration,
  estimateToolSearchResultChars,
  getDiscoveredTools,
  isToolSearchResult,
} from "./tool-search-output";
import type { ProviderName } from "./types";

const CHARS_PER_TOKEN = 4;

// Images cost a roughly fixed, resolution-bounded number of tokens regardless of byte size: base64 is
// transport only, decoded server-side before the vision encoder. Counting base64 length here would
// over-count ~100-1000x and spuriously trip compaction — which prepends a summary and reshuffles the
// message prefix, destroying prompt-cache hits on every image-bearing turn. A bounded per-image
// estimate (providers cap image cost around 85-1600 tokens) keeps the trigger honest.
const IMAGE_TOKEN_ESTIMATE = 1500;

/**
 * Estimate token count from message content.
 * Text uses the chars/4 heuristic (D038 — matches pi-agent); images use a bounded per-image estimate.
 */
export function estimateTokens(messages: Message[], provider?: ProviderName, previousMessages?: Message[]): number {
  let chars = 0;
  let imageTokens = 0;
  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        chars += msg.content.length;
      } else {
        for (const block of msg.content) {
          if (block.type === "text") chars += block.text.length;
          // `image` carries base64 data; `local_image` is materialized to an image before sending.
          else if (block.type === "image" || block.type === "local_image") imageTokens += IMAGE_TOKEN_ESTIMATE;
          else chars += JSON.stringify(block).length;
        }
      }
    } else if (msg.role === "assistant") {
      if ((provider === undefined || provider === "anthropic") && msg.providerState?.provider === "anthropic") {
        for (const { block } of msg.providerState.toolSearchBlocks) chars += JSON.stringify(block).length;
      }
      for (const block of msg.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "tool_call") chars += JSON.stringify(block.input).length + block.name.length;
      }
    } else if (msg.role === "tool_result") {
      const result = toolResultForModel(msg);
      if ((provider === undefined || provider === "openai" || provider === "chatgpt") && isToolSearchResult(result)) {
        chars += estimateToolSearchResultChars(result, provider);
      } else {
        chars += result.output.length;
      }
      imageTokens += (result.outputImages?.length ?? 0) * IMAGE_TOKEN_ESTIMATE;
    }
  }
  if (provider === "gemini") {
    const discovered = getDiscoveredTools(messages);
    if (discovered.size > 0) {
      const previous = previousMessages && getDiscoveredTools(previousMessages);
      for (const tool of discovered.values()) {
        if (!previous?.has(tool.name)) chars += JSON.stringify(buildGeminiFunctionDeclaration(tool)).length;
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + imageTokens;
}
