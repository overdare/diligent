import type {
  ModelRef as ProtocolModelRef,
  ProviderErrorReason as ProtocolProviderErrorReason,
  ProviderErrorType as ProtocolProviderErrorType,
  ProviderName as ProtocolProviderName,
  ThinkingEffort as ProtocolThinkingEffort,
} from "@diligent/protocol";
import {
  ProviderErrorReason as ProtocolProviderErrorReasonValues,
  ProviderErrorType as ProtocolProviderErrorTypeValues,
} from "@diligent/protocol";
import type { EventStream } from "../event-stream";
import type { ObjectJsonSchema } from "../tool/input-schema";
import type { AssistantMessage, ContentBlock, Message, StopReason, Usage } from "../types";
import type { StreamTurnScope } from "./turn-scope";

export interface SystemSection {
  tag?: string; // XML wrapper: "memory", "user_instructions", "collaboration_mode"
  tagAttributes?: Record<string, string>; // e.g. { path: "/p/AGENTS.md" }
  label: string; // debug label: "base", "memory", "mode"
  content: string; // raw text content
  cacheControl?: "ephemeral"; // hint for Anthropic cache breakpoints
}

export type ThinkingEffort = ProtocolThinkingEffort;

export type ProviderName = ProtocolProviderName;
export type ModelRef = ProtocolModelRef;

export interface ModelInfo extends ModelRef {
  /** Human-facing label for the picker; falls back to `modelId` when unset. */
  display?: string;
  aliases?: string[];
  contextWindow: number;
  maxOutputTokens: number;
  inputCostPer1M?: number;
  outputCostPer1M?: number;
  supportsThinking: boolean;
  supportedEfforts?: ThinkingEffort[];
  supportsVision?: boolean;
  supportsFastMode?: boolean;
}

export interface Model extends ModelRef {
  contextWindow: number;
  maxOutputTokens: number;
  inputCostPer1M?: number; // cost per 1M input tokens in USD
  outputCostPer1M?: number; // cost per 1M output tokens in USD
  cacheReadCostPer1M?: number; // cost per 1M cache-read tokens in USD
  cacheWriteCostPer1M?: number; // cost per 1M cache-write tokens in USD
  supportsThinking: boolean;
  supportedEfforts?: ThinkingEffort[];
  supportsVision?: boolean;
  supportsFastMode?: boolean;
  supportsAdaptiveThinking?: boolean; // opus/sonnet/fable: model decides budget
  supportsXhighEffort?: boolean; // adaptive Anthropic models that accept output_config.effort=xhigh
  thinkingBudgets?: {
    // effort-level budgets for non-adaptive models
    low: number;
    medium: number;
    high: number;
    max: number;
  };
}

export function resolveMaxTokens(model: Model, reservePercent = 16): number {
  const normalizedReservePercent = Number.isFinite(reservePercent) ? Math.min(Math.max(reservePercent, 0), 100) : 16;
  const bufferedContextTokens = Math.floor(model.contextWindow * (normalizedReservePercent / 100));
  return Math.max(1, Math.min(model.maxOutputTokens, bufferedContextTokens));
}

// D003: StreamFunction — the provider contract
export type StreamFunction = (
  model: Model,
  context: StreamContext,
  options: StreamOptions,
) => EventStream<ProviderEvent, ProviderResult>;

export interface StreamContext {
  localImageLoader?: import("./image-io").LocalImageLoader;
  systemPrompt: SystemSection[];
  messages: Message[];
  tools: ToolDefinition[];
  compactionSummary?: Record<string, unknown>;
}

/**
 * Transport facts for one request exchange. Timestamps are epoch ms. Providers push a fresh
 * snapshot as an `exchange` event when the first server event arrives and again when generation
 * starts; a later snapshot supersedes earlier ones, including those of a replayed or retried request.
 */
export interface ProviderExchange {
  /** When the request was written to the transport. */
  requestStartedAt: number;
  transport: string;
  connectionReused?: boolean;
  /** Only new input was sent on top of a connection-local previous response. */
  chained?: boolean;
  requestBytes?: number;
  inputItems?: number;
  /** First server event of any kind. */
  firstEventAt?: number;
  /** First event showing generation started, including hidden or encrypted reasoning. */
  firstTokenAt?: number;
}

export interface ModelExchangeObservation {
  firstText(): void;
  /** First thinking, text, tool call, or content block output. */
  firstOutput(): void;
  /** Receives each `exchange` snapshot of the observed request. */
  exchange(exchange: ProviderExchange): void;
  usage(counts: {
    prompt?: number;
    completion?: number;
    total?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
  }): void;
  end(output?: AssistantMessage, failure?: { errorType?: string; statusCode?: number }): void;
}

export interface StreamOptions {
  observeExchange?(
    model: Model,
    input: { instructions?: unknown; input?: unknown; reasoningEffort?: string; serviceTier?: string },
  ): ModelExchangeObservation | undefined;
  signal?: AbortSignal;
  maxTokens?: number;
  /** Ignored by Anthropic, whose API version 2026-10-21 rejects sampling parameters. */
  temperature?: number;
  sessionId?: string;
  effort?: ThinkingEffort;
  fastMode?: boolean;
  /** Sticky routing token shared across retries within a single turn. Set once from the
   *  first successful response header; replayed on subsequent requests in the same turn. */
  turnStateRef?: { value: string | undefined };
  /** Ephemeral provider resource lifetime shared by every sample in one user turn. */
  turnScope?: StreamTurnScope;
}

export interface WebToolUserLocation {
  type: "approximate";
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
}

export interface FunctionToolDefinition {
  kind: "function";
  deferLoading?: boolean;
  name: string;
  description: string;
  /**
   * Always an object schema. Build it with `toToolInputSchema` so provider adapters can forward
   * it as-is instead of each re-deriving the `type: "object"` tag.
   */
  inputSchema: ObjectJsonSchema;
}

export interface ProviderBuiltinToolDefinition {
  kind: "provider_builtin";
  capability: "web";
  options?: {
    maxUses?: number;
    allowedDomains?: string[];
    blockedDomains?: string[];
    citationsEnabled?: boolean;
    maxContentTokens?: number;
    userLocation?: WebToolUserLocation;
  };
}

export const CLIENT_TOOL_SEARCH_NAME = "tool_search";

export interface ClientToolSearchDefinition {
  kind: "client_tool_search";
  name: string;
  description: string;
  parameters: ObjectJsonSchema;
}

export type ToolDefinition = FunctionToolDefinition | ProviderBuiltinToolDefinition | ClientToolSearchDefinition;

// Provider error classification (D010)
export type ProviderErrorType = ProtocolProviderErrorType;
export const ProviderErrorType = ProtocolProviderErrorTypeValues;

export type ProviderErrorReason = ProtocolProviderErrorReason;
export const ProviderErrorReason = ProtocolProviderErrorReasonValues;

export const CONTEXT_OVERFLOW_ERROR_MESSAGE = "The model context window was exceeded.";

export interface ProviderErrorOptions {
  errorType: ProviderErrorType;
  isRetryable: boolean;
  retryAfterMs?: number;
  statusCode?: number;
  cause?: Error;
  reason?: ProviderErrorReason;
}

export class ProviderError extends Error {
  public readonly errorType: ProviderErrorType;
  public readonly isRetryable: boolean;
  public readonly retryAfterMs?: number;
  public readonly statusCode?: number;
  public readonly cause?: Error;
  public readonly reason?: ProviderErrorReason;

  constructor(message: string, options: ProviderErrorOptions);
  constructor(
    message: string,
    errorType: ProviderErrorType,
    isRetryable: boolean,
    retryAfterMs?: number,
    statusCode?: number,
    cause?: Error,
    reason?: ProviderErrorReason,
  );
  constructor(
    message: string,
    optionsOrType: ProviderErrorOptions | ProviderErrorType,
    isRetryable?: boolean,
    retryAfterMs?: number,
    statusCode?: number,
    cause?: Error,
    reason?: ProviderErrorReason,
  ) {
    super(message);
    this.name = "ProviderError";
    let options: ProviderErrorOptions;
    if (typeof optionsOrType === "string") {
      options = {
        errorType: optionsOrType,
        isRetryable: isRetryable ?? false,
        retryAfterMs,
        statusCode,
        cause,
        reason,
      };
    } else {
      options = optionsOrType;
    }
    this.errorType = options.errorType;
    this.isRetryable = options.isRetryable;
    this.retryAfterMs = options.retryAfterMs;
    this.statusCode = options.statusCode;
    this.cause = options.cause;
    this.reason = options.reason;
  }
}

/** Retry history attached to the `done` event of a call that needed more than one attempt. */
export interface ProviderRetrySummary {
  attempts: number;
  /** Sum of the scheduled backoff delays. */
  delayMs: number;
  /** Epoch ms when the successful attempt began. */
  finalAttemptStartedAt: number;
}

export type ProviderEvent =
  | { type: "start" }
  | { type: "exchange"; exchange: ProviderExchange }
  | { type: "text_delta"; delta: string }
  | { type: "text_end"; text: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_end"; thinking: string }
  | { type: "content_block"; block: ContentBlock }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; delta: string }
  | { type: "tool_call_end"; id: string; name: string; input: Record<string, unknown> }
  | { type: "usage"; usage: Usage }
  | { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; error: ProviderError }
  | { type: "done"; stopReason: StopReason; message: AssistantMessage; retry?: ProviderRetrySummary }
  | { type: "error"; error: Error };

export interface ProviderResult {
  message: AssistantMessage;
}
