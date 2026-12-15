// @summary Anthropic native compaction request and response handling
import type { NativeCompactFn } from "../native-compaction";
import { ANTHROPIC_FILES_BETA, getAnthropicImageFiles, isFileSourceRejection } from "./image-files";
import { convertMessages, ensureAnthropicCompactionConversationEndsWithUser } from "./messages";
import { ANTHROPIC_API_VERSION, anthropicThinkingBinding, toAnthropicBlocks } from "./request";
import { convertTools } from "./web-tools";

function resolveAnthropicBaseUrl(baseUrl?: string): string {
  const resolved = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return resolved.endsWith("/v1") ? resolved : `${resolved}/v1`;
}

function extractAnthropicCompactionSummary(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const rawBlock of content) {
    if (!isRecord(rawBlock) || rawBlock.type !== "compaction") continue;
    if (typeof rawBlock.content !== "string" || !rawBlock.content.trim()) continue;
    const block: Record<string, unknown> = { type: "compaction", content: rawBlock.content };
    if (isRecord(rawBlock.cache_control)) block.cache_control = rawBlock.cache_control;
    return block;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCompactionCapabilityRejection(details: string | undefined): boolean {
  if (!details) return false;
  return (
    /model.{0,100}(?:does not support|doesn't support|not supported|unsupported).{0,100}compaction/i.test(details) ||
    /compaction.{0,100}(?:not supported|unsupported|unavailable|not available).{0,100}model/i.test(details) ||
    /(?:unsupported|unknown|unrecognized).{0,100}(?:beta.{0,40})?compact-2026-01-12/i.test(details) ||
    /compact-2026-01-12.{0,100}(?:unsupported|not supported|unknown|unrecognized)/i.test(details)
  );
}

export function createAnthropicNativeCompaction(apiKey: string, baseUrl?: string): NativeCompactFn {
  const baseUrlWithVersion = resolveAnthropicBaseUrl(baseUrl);
  const endpoint = `${baseUrlWithVersion}/messages`;
  const imageFiles = getAnthropicImageFiles(apiKey, baseUrlWithVersion);
  return async (input) => {
    const tools = convertTools(input.tools ?? []);
    const binding = anthropicThinkingBinding(input.model.modelId);
    const rawMessages = await convertMessages(input.messages, input.compactionSummary, input.localImageLoader, tools);
    const normalizedMessages = ensureAnthropicCompactionConversationEndsWithUser(rawMessages);
    let referenced = { messages: normalizedMessages, usesFiles: false };
    if (imageFiles) referenced = await imageFiles.reference(normalizedMessages);
    const send = (messages: unknown[], usesFiles: boolean): Promise<Response> => {
      const body: Record<string, unknown> = {
        model: input.model.modelId,
        max_tokens: Math.max(256, Math.min(input.model.maxOutputTokens, 4_096)),
        messages,
        context_management: {
          edits: [
            {
              type: "compact_20260112",
              trigger: { type: "input_tokens", value: 50_000 },
              pause_after_compaction: true,
            },
          ],
        },
      };
      const betas = ["compact-2026-01-12"];
      if (binding) {
        body.thinking = binding.thinking;
        betas.push(binding.beta);
      }
      if (usesFiles) betas.push(ANTHROPIC_FILES_BETA);
      if (input.systemPrompt.length > 0) body.system = toAnthropicBlocks(input.systemPrompt);
      if (tools.length > 0) {
        body.tools = tools;
        body.tool_choice = { type: "none" };
      }
      return fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
          "anthropic-beta": betas.join(","),
        },
        body: JSON.stringify(body),
        signal: input.signal,
      });
    };

    let response = await send(referenced.messages, referenced.usesFiles);
    if (imageFiles && referenced.usesFiles && isFileSourceRejection(response.status)) {
      const rejected = response;
      response = await send(normalizedMessages, false);
      // Only an inline success proves the file references caused the rejection.
      if (response.ok) imageFiles.disable((await readErrorBody(rejected)) ?? `status_${rejected.status}`);
    }

    if (!response.ok) {
      const errorDetails = await readErrorBody(response);
      if (
        response.status === 404 ||
        response.status === 405 ||
        ((response.status === 400 || response.status === 422) && isCompactionCapabilityRejection(errorDetails))
      ) {
        return {
          status: "unsupported",
          reason: errorDetails ? `status_${response.status} ${errorDetails}` : `status_${response.status}`,
        };
      }
      let message: string;
      if (errorDetails) {
        message = `Anthropic native compaction failed (${response.status}) ${errorDetails}`;
      } else {
        message = `Anthropic native compaction failed (${response.status})`;
      }
      throw new Error(message);
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const compactionSummary = extractAnthropicCompactionSummary(payload.content);
    const summary = typeof compactionSummary?.content === "string" ? compactionSummary.content : undefined;
    const stopReason = typeof payload.stop_reason === "string" ? payload.stop_reason : undefined;
    const payloadKeys = Object.keys(payload).slice(0, 8).join(",") || "none";
    if (!summary?.trim() || !compactionSummary) {
      return {
        status: stopReason && stopReason !== "compaction" ? "skipped" : "unsupported",
        reason: `missing_compaction_block stop_reason=${stopReason ?? "-"} payload_keys=${payloadKeys}`,
      };
    }
    return { status: "ok", summary, compactionSummary };
  };
}

async function readErrorBody(response: Response): Promise<string | undefined> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const payload = (await response.json()) as Record<string, unknown>;
      return JSON.stringify(payload);
    } catch {
      return undefined;
    }
  }

  try {
    const text = (await response.text()).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}
