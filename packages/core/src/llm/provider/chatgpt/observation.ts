// @summary Reports one transport exchange at a time, including replay on a reused socket.
import type { EventStream } from "../../../event-stream";
import type { AssistantMessage } from "../../../types";
import {
  type Model,
  type ModelExchangeObservation,
  ProviderError,
  type ProviderEvent,
  type ProviderResult,
  type StreamOptions,
} from "../../types";

function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// biome-ignore lint/plugin/no-tiny-function: five readers share this record coercion
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

// biome-ignore lint/plugin/no-tiny-function: six readers share this non-negative integer coercion
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function observeExchanges(
  model: Model,
  start: NonNullable<StreamOptions["observeExchange"]>,
  stream: EventStream<ProviderEvent, ProviderResult>,
) {
  let active: ModelExchangeObservation | undefined;
  let firstText = false;
  let firstOutput = false;
  const finish = (message?: AssistantMessage, error?: unknown) => {
    const current = active;
    active = undefined;
    let failure: Parameters<ModelExchangeObservation["end"]>[1];
    if (error instanceof ProviderError) {
      failure = { errorType: error.errorType, statusCode: error.statusCode };
    } else if (!message) {
      failure = {};
    }
    safely(() => current?.end(message, failure));
  };
  stream.subscribe((event) => {
    if (!active) return;
    if (event.type === "text_delta" && event.delta && !firstText) {
      firstText = true;
      safely(() => active?.firstText());
    }
    if (
      !firstOutput &&
      ((event.type === "text_delta" && event.delta) ||
        (event.type === "thinking_delta" && event.delta) ||
        event.type === "content_block" ||
        event.type === "tool_call_start" ||
        event.type === "tool_call_delta" ||
        event.type === "tool_call_end")
    ) {
      firstOutput = true;
      safely(() => active?.firstOutput());
    }
    if (event.type === "exchange") safely(() => active?.exchange(event.exchange));
    if (event.type === "done") finish(event.message);
    if (event.type === "error") finish(undefined, event.error);
  });
  return {
    begin(body: Record<string, unknown>) {
      firstText = false;
      firstOutput = false;
      const effort = object(body.reasoning)?.effort;
      active = safely(() =>
        start(model, {
          instructions: body.instructions,
          input: body.input,
          ...(typeof effort === "string" && { reasoningEffort: effort }),
          ...(typeof body.service_tier === "string" && { serviceTier: body.service_tier }),
        }),
      );
    },
    terminal(event: Record<string, unknown>) {
      if (!active) return;
      const type = event.type;
      if (type !== "response.completed" && type !== "response.incomplete" && type !== "response.failed") return;
      const usage = object(object(event.response)?.usage);
      if (!usage) return;
      const prompt = count(usage.input_tokens),
        completion = count(usage.output_tokens);
      const cached = object(usage.input_tokens_details);
      safely(() =>
        active?.usage({
          prompt,
          completion,
          total:
            count(usage.total_tokens) ??
            (prompt !== undefined && completion !== undefined ? prompt + completion : undefined),
          cacheRead: count(cached?.cached_tokens),
          cacheWrite: count(cached?.cache_write_tokens),
          reasoning: count(object(usage.output_tokens_details)?.reasoning_tokens),
        }),
      );
    },
    fail(error?: unknown) {
      finish(undefined, error);
    },
  };
}
