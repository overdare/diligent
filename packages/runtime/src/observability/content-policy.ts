// @summary Fail-closed projection of authorized, observation metadata and explicit current-turn text.
import { ProviderErrorType } from "@diligent/protocol";

export interface ObservationPolicySnapshot {
  granted: boolean;
  generation: number;
  userId?: string;
  contentMode: "none" | "current-turn" | "full";
}

export interface ObservationMetadata {
  generation: number;
  userId: string;
  attributes: Readonly<Record<string, unknown>>;
}

/** Match the gateway limit and keep whole UTF-8 characters after masking. */
export function maskTurnText(text: string, mask: (text: string) => string): string {
  const bytes = Buffer.from(mask(text).trim(), "utf8");
  if (bytes.length <= 8192) return bytes.toString("utf8");
  let end = 8192;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

const numericAttributes = new Set([
  "diligent.retry.attempt",
  "diligent.request_bytes",
  "diligent.input_items",
  "llm.token_count.total",
  "llm.token_count.prompt",
  "llm.token_count.completion",
  "llm.token_count.prompt_details.cache_read",
  "llm.token_count.prompt_details.cache_write",
  "llm.token_count.completion_details.reasoning",
]);

const durationAttributes = new Set([
  "diligent.first_text_ms",
  "diligent.first_event_ms",
  "diligent.first_token_ms",
  "diligent.first_output_ms",
]);

const booleanAttributes = new Set(["diligent.connection_reused", "diligent.chained"]);

const enumAttributes: Readonly<Record<string, ReadonlySet<unknown>>> = {
  "diligent.transport": new Set(["websocket", "http_sse"]),
  "diligent.reasoning_effort": new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  "diligent.service_tier": new Set(["auto", "default", "flex", "priority", "scale"]),
};

/** Returns only explicitly allowed metadata for the same authorized consent generation. */
export function projectObservation(
  observation: ObservationMetadata,
  policy: ObservationPolicySnapshot,
): Record<string, string | number | boolean> | null {
  if (
    !policy.granted ||
    !policy.userId ||
    policy.userId !== observation.userId ||
    policy.generation !== observation.generation
  ) {
    return null;
  }
  const projected: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(observation.attributes)) {
    if (
      key === "error.type" &&
      typeof value === "string" &&
      Object.values(ProviderErrorType).some((type) => type === value)
    ) {
      projected[key] = value;
    } else if (
      key === "http.response.status_code" &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599
    ) {
      projected[key] = value;
    } else if (
      (key === "diligent.auth_mode" && value === "chatgpt_login") ||
      (key === "diligent.error.category" && (value === "tool" || value === "provider" || value === "workflow")) ||
      (key === "diligent.error.phase" && (value === "execute" || value === "save"))
    ) {
      projected[key] = value;
    } else if (key === "diligent.error.code" && typeof value === "number" && Number.isSafeInteger(value)) {
      projected[key] = value;
    } else if ((key === "llm.provider" || key === "llm.system") && (value === "openai" || value === "anthropic")) {
      projected[key] = value;
    } else if (numericAttributes.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      projected[key] = value;
    } else if (durationAttributes.has(key) && typeof value === "number" && Number.isFinite(value) && value >= 0) {
      projected[key] = value;
    } else if (booleanAttributes.has(key) && typeof value === "boolean") {
      projected[key] = value;
    } else if (enumAttributes[key]?.has(value)) {
      projected[key] = value as string;
    } else if (
      (key === "llm.model_name" || key === "tool.name" || key === "diligent.model_call.id") &&
      typeof value === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value)
    ) {
      projected[key] = value;
    }
  }
  return projected;
}
