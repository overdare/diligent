// @summary Agent-layer compaction helpers — shouldCompact, message selection, runCompaction

import { COMPACTION_MIN_INPUT_TOKENS, compact as llmCompact } from "../llm/compaction";
import { toolResultForModel } from "../llm/model-messages";
import type { NativeCompactFn } from "../llm/provider/native-compaction";
import { estimateTokens } from "../llm/tokens";
import type { Model, ProviderName, StreamFunction, SystemSection } from "../llm/types";
import type { AssistantMessage, Message } from "../types";
import type { AgentStream, CompactionConfig } from "./types";

export type { CompactionPrompts, CompactMessagesResult } from "../llm/compaction";
// Re-export estimateTokens and LLM-layer compaction types so consumers can import from either location
export { estimateTokens } from "../llm/tokens";

/**
 * Prefix injected before a compaction summary so the resuming model understands
 * that a prior model produced the summary (codex-style handoff framing).
 */
export const COMPACTION_SUMMARY_PREFIX =
  "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";

/**
 * Check if compaction should trigger.
 * D038: contextTokens > contextWindow * (1 - reservePercent / 100)
 *
 * Uses the last assistant message's actual provider usage tokens when available,
 * falling back to the chars/4 heuristic.
 */
export interface CompactionDecision {
  estimatedTokens: number;
  reserveTokens: number;
  thresholdTokens: number;
  shouldCompact: boolean;
  source: "assistant_usage" | "estimated_messages";
}

function getAssistantContextWindowUsage(message: AssistantMessage | undefined): number | undefined {
  if (!message) return undefined;
  const usage = message.usage;
  const total = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

function getLastAssistantContextWindowUsage(messages: Message[], provider?: ProviderName): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const usage = getAssistantContextWindowUsage(message);
    if (usage !== undefined) {
      const previous = provider === "gemini" && message.model.provider === provider ? messages.slice(0, i) : undefined;
      return usage + estimateTokens(messages.slice(i + 1), provider, previous);
    }
  }
  return undefined;
}

export function getCompactionDecision(
  allMessages: Message[],
  contextWindow: number,
  reservePercent: number,
  provider?: ProviderName,
): CompactionDecision {
  const estimateProvider = provider ?? allMessages.findLast((message) => message.role === "assistant")?.model.provider;
  const assistantUsageTokens = getLastAssistantContextWindowUsage(allMessages, estimateProvider);
  const messageEstimatedTokens = estimateTokens(allMessages, estimateProvider);
  let estimatedTokens: number;
  if (assistantUsageTokens !== undefined) {
    estimatedTokens = Math.max(assistantUsageTokens, messageEstimatedTokens);
  } else {
    estimatedTokens = messageEstimatedTokens;
  }
  const reserveTokens = Math.floor(contextWindow * (reservePercent / 100));
  const thresholdTokens = contextWindow - reserveTokens;
  let tokenSource: "assistant_usage" | "estimated_messages" = "estimated_messages";
  if (assistantUsageTokens !== undefined && assistantUsageTokens >= messageEstimatedTokens) {
    tokenSource = "assistant_usage";
  }
  return {
    estimatedTokens,
    reserveTokens,
    thresholdTokens,
    shouldCompact: estimatedTokens > thresholdTokens,
    source: tokenSource,
  };
}

export function shouldCompact(
  allMessages: Message[],
  contextWindow: number,
  reservePercent: number,
  provider?: ProviderName,
): boolean {
  return getCompactionDecision(allMessages, contextWindow, reservePercent, provider).shouldCompact;
}

/**
 * Strip outputImages from tool_result messages before they are sent to the
 * summarizer. The summary itself is text, so re-uploading multi-MB base64
 * images for summarization wastes tokens and yields no benefit; we replace
 * them with a textual marker so the model still knows an image was loaded.
 */
function stripOutputImagesForSummarization(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (msg.role !== "tool_result") return msg;
    if (msg.isError) return toolResultForModel(msg);
    if (!msg.outputImages || msg.outputImages.length === 0) return msg;
    const count = msg.outputImages.length;
    const marker = `\n[${count} image${count > 1 ? "s" : ""} omitted from compaction]`;
    const { outputImages: _omit, ...rest } = msg;
    return { ...rest, output: msg.output + marker };
  });
}

export interface RunCompactionInput {
  messages: Message[];
  tools?: import("../llm/types").ToolDefinition[];
  /** Messages kept verbatim after the compacted history, such as a newly submitted user message. */
  preservedMessages?: Message[];
  model: Model;
  systemPrompt: SystemSection[];
  compactionSummary?: Record<string, unknown>;
  sessionId?: string;
  localImageLoader?: import("../llm/image-io").LocalImageLoader;
  compactionConfig: CompactionConfig;
  llmMsgStreamFn: StreamFunction;
  llmCompactionFn?: NativeCompactFn;
  stream: AgentStream;
  signal?: AbortSignal;
  /** Context-overflow recovery may make one bounded attempt below the normal minimum. */
  bypassMinimum?: boolean;
}

export interface RunCompactionResult {
  compacted: boolean;
  summary: string;
  messages: Message[];
  compactionSummary?: Record<string, unknown>;
  tokensBefore: number;
  tokensAfter: number;
  /** Why an uncompacted result was returned; absent when compacted. */
  rejectionReason?: "below_minimum" | "not_shrinking";
}

function estimateCompactionSummaryTokens(compactionSummary?: Record<string, unknown>): number {
  if (!compactionSummary) return 0;
  return Math.ceil(JSON.stringify(compactionSummary).length / 4);
}

// biome-ignore lint/plugin/no-tiny-function: names the effective-context token formula shared by two callers
function estimateEffectiveContextTokens(
  messages: Message[],
  compactionSummary: Record<string, unknown> | undefined,
  provider: ProviderName,
): number {
  return estimateTokens(messages, provider) + estimateCompactionSummaryTokens(compactionSummary);
}

function findUnconsumedDiscovery(
  messages: Message[],
  provider: ProviderName,
): { index: number; toolCallId: string } | undefined {
  if (provider !== "openai" && provider !== "chatgpt" && provider !== "gemini") return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const calls = new Set(message.content.flatMap((block) => (block.type === "tool_call" ? [block.id] : [])));
    const discovery = messages
      .slice(index + 1)
      .find(
        (result) =>
          result.role === "tool_result" &&
          calls.has(result.toolCallId) &&
          !result.isError &&
          result.loadedTools?.length,
      );
    if (discovery?.role === "tool_result") return { index, toolCallId: discovery.toolCallId };
    return undefined;
  }
  return undefined;
}

/**
 * Run compaction unconditionally: selects messages, calls LLM compact, applies summary prefix,
 * and emits compaction_start/end events. Returns the compacted message array — does not mutate in-place.
 */
export async function runCompaction(input: RunCompactionInput): Promise<RunCompactionResult> {
  const discovery = findUnconsumedDiscovery(input.messages, input.model.provider);
  const originalMessages = [...input.messages, ...(input.preservedMessages ?? [])];
  const compactableMessages = discovery ? input.messages.slice(0, discovery.index) : input.messages;
  const messagesToSummarize = stripOutputImagesForSummarization(compactableMessages);
  const preservedMessages = originalMessages.slice(compactableMessages.length);
  const candidateEstimate =
    estimateTokens(messagesToSummarize, input.model.provider) +
    (input.llmCompactionFn ? estimateCompactionSummaryTokens(input.compactionSummary) : 0);
  // Mirror the compaction trigger (getCompactionDecision): prefer the provider-reported context
  // usage over the chars/4 estimate. estimateTokens() counts message content only — it excludes the
  // system prompt, tool schemas, and cached tokens that dominate real context for providers like
  // ChatGPT. Gating solely on the estimate lets a context-full session fall below
  // COMPACTION_MIN_INPUT_TOKENS and silently no-op even though the usage-based trigger already fired
  // (QA-10459: a 115%-full ChatGPT session never compacted).
  const candidateUsageTokens = getLastAssistantContextWindowUsage(compactableMessages, input.model.provider);
  const candidateTokens =
    candidateUsageTokens !== undefined ? Math.max(candidateUsageTokens, candidateEstimate) : candidateEstimate;
  // tokensBefore must be usage-aware for the same reason: the shrink gate below compares the
  // candidate result against it, and a native compactionSummary blob can estimate (JSON/4) near the
  // conversation's own chars/4 estimate while still being far smaller than the real context the
  // provider reported. Comparing blob-estimate against estimate-only tokensBefore then rejects every
  // attempt, permanently — the QA-10459 session triggered compaction for ~120 consecutive turns
  // with zero adoptions while real usage grew to 122% of the context window.
  const assistantUsageTokens = getLastAssistantContextWindowUsage(originalMessages, input.model.provider);
  const estimatedTokensBefore = estimateEffectiveContextTokens(
    originalMessages,
    input.compactionSummary,
    input.model.provider,
  );
  const tokensBefore =
    assistantUsageTokens !== undefined ? Math.max(assistantUsageTokens, estimatedTokensBefore) : estimatedTokensBefore;
  if (!input.bypassMinimum && candidateTokens < COMPACTION_MIN_INPUT_TOKENS) {
    return {
      compacted: false,
      summary: "",
      messages: originalMessages,
      compactionSummary: input.compactionSummary,
      tokensBefore,
      tokensAfter: tokensBefore,
      rejectionReason: "below_minimum",
    };
  }
  if (compactableMessages.length === 0 && input.compactionSummary === undefined) {
    return {
      compacted: false,
      summary: "",
      messages: originalMessages,
      tokensBefore,
      tokensAfter: tokensBefore,
      rejectionReason: "not_shrinking",
    };
  }

  const [firstMessage] = messagesToSummarize;
  const startsWithPreviousSummary =
    firstMessage?.role === "user" &&
    typeof firstMessage.content === "string" &&
    firstMessage.content.startsWith(COMPACTION_SUMMARY_PREFIX);
  const result = await llmCompact({
    model: input.model,
    messages: messagesToSummarize,
    tools: input.tools,
    systemPrompt: input.systemPrompt,
    compactionSummary: input.compactionSummary,
    sessionId: input.sessionId,
    localImageLoader: input.localImageLoader,
    config: input.compactionConfig,
    pinnedMessageCount: startsWithPreviousSummary ? 1 : 0,
    signal: input.signal,
    streamFn: input.llmMsgStreamFn,
    llmCompactionFn: input.llmCompactionFn,
  });
  let summary: string;
  if (result.mode === "local") {
    summary = `${COMPACTION_SUMMARY_PREFIX}\n\n${result.displaySummary ?? ""}`.trim();
  } else {
    summary = result.displaySummary ?? "";
  }
  let messages: Message[];
  if (result.compactionSummary) {
    messages = [...preservedMessages];
  } else {
    messages = [{ role: "user" as const, content: summary, timestamp: Date.now() }, ...preservedMessages];
  }
  const tokensAfterCandidate = estimateEffectiveContextTokens(messages, result.compactionSummary, input.model.provider);
  if (tokensAfterCandidate >= tokensBefore) {
    return {
      compacted: false,
      summary: "",
      messages: originalMessages,
      compactionSummary: input.compactionSummary,
      tokensBefore,
      tokensAfter: tokensBefore,
      rejectionReason: "not_shrinking",
    };
  }

  input.stream.emit({ type: "compaction_start", estimatedTokens: tokensBefore });
  input.stream.emit({
    type: "compaction_end",
    tokensBefore,
    tokensAfter: tokensAfterCandidate,
    summary,
    compactionSummary: result.compactionSummary,
    ...(discovery ? { preservedToolSearchCallId: discovery.toolCallId } : {}),
  });
  return {
    compacted: true,
    summary,
    messages,
    compactionSummary: result.compactionSummary,
    tokensBefore,
    tokensAfter: tokensAfterCandidate,
  };
}
