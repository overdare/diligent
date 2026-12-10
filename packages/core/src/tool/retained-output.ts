// @summary Preserve complete public bytes once while independently budgeting the caller's presentation

import type { ExecuteToolOptions } from "./executor";
import type { ToolContext, ToolResult } from "./types";

function prefix(text: string, limit: number): string {
  if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
  const bytes = Buffer.allocUnsafe(limit);
  return bytes.toString("utf8", 0, bytes.write(text, 0, limit, "utf8"));
}

/** Undefined leaves a legacy result on its existing executor path. */
export async function deliverRetained(
  result: ToolResult,
  ctx: ToolContext,
  options: ExecuteToolOptions | undefined,
  maxBytes: number,
  bytes: number,
): Promise<ToolResult | undefined> {
  const store = options?.outputStore?.results;
  const historyLimit = options?.historyLimit;
  const historyOnly = historyLimit !== undefined && result.output.length > historyLimit;
  if (result.metadata?.error) return;
  const source = result.publicPayload?.source ?? result.output;
  const mediaType = result.publicPayload?.mediaType ?? "text/plain";
  const textLike = mediaType.startsWith("text/") || /(?:\/|\+)json(?:;|$)/i.test(mediaType);
  if (
    typeof source === "string" &&
    textLike &&
    !options?.returnReader &&
    bytes <= maxBytes &&
    !historyOnly &&
    result.publicPayload?.sourceCompleteness !== "partial" &&
    (!result.publicPayload || Buffer.byteLength(source) <= Math.min(maxBytes, historyLimit ?? maxBytes))
  )
    return;
  if (!store || !ctx.sessionId) {
    if (typeof source !== "string")
      return { output: "producer_succeeded_result_not_retained: no session result store", metadata: { error: true } };
    return;
  }
  const { publicPayload, render: _render, ...rest } = result;
  const metadata = { ...result.metadata };
  if (metadata.result === result.output || metadata.result === publicPayload?.source) delete metadata.result;
  if (metadata.mcpServer && metadata.mcpTool) delete metadata.mcpResult;
  let preview = prefix(result.output, Math.min(4096, maxBytes));
  try {
    const descriptor = await store.retain(
      ctx.sessionId,
      source,
      mediaType,
      ctx.signal,
      publicPayload?.sourceCompleteness ?? (metadata.truncated ? "partial" : "complete"),
    );
    ctx.branchAccess?.resultRefs.add(descriptor.ref);
    const inlineStream =
      typeof source !== "string" &&
      textLike &&
      !options?.returnReader &&
      descriptor.sourceCompleteness === "complete" &&
      descriptor.byteLength <= maxBytes &&
      bytes <= maxBytes;
    if (publicPayload && textLike) {
      if (typeof source === "string") preview = prefix(source, Math.min(4096, maxBytes));
      else {
        const limit = inlineStream ? descriptor.byteLength : Math.min(4096, maxBytes, descriptor.byteLength);
        const decoder = new TextDecoder();
        preview = "";
        let cursor: string | undefined;
        for (let offset = 0; offset < limit; ) {
          const page = await store.page(ctx.sessionId, descriptor.ref, { byteMode: true, cursor }, ctx.signal);
          if (typeof page.value !== "string") throw new Error("Invalid byte page");
          const part = Buffer.from(page.value, "base64").subarray(0, limit - offset);
          offset += part.length;
          preview += decoder.decode(part, { stream: offset < descriptor.byteLength });
          if (page.complete) break;
          cursor = page.cursor;
        }
      }
    }
    const notice = `Result ${descriptor.ref} (${descriptor.byteLength} bytes, ${mediaType}, ${descriptor.sourceCompleteness}). Inspect with read_result.`;
    const inlineGuest =
      options?.historyLimit !== undefined &&
      bytes <= maxBytes &&
      !options.returnReader &&
      (!publicPayload || (typeof source === "string" && Buffer.byteLength(source) <= maxBytes));
    const shownBytes = Buffer.byteLength(preview);
    let output = inlineStream ? preview : result.output;
    if (!inlineGuest && !inlineStream)
      output = `${preview}\n${descriptor.byteLength > shownBytes ? "[Preview: start of result] " : ""}${notice}`;
    return {
      ...rest,
      output,
      metadata: {
        ...metadata,
        retainedResult: descriptor,
        ...(bytes > maxBytes ? { truncated: true, truncatedFrom: { bytes } } : {}),
      },
    };
  } catch (error) {
    return {
      ...rest,
      output: `${preview}\nproducer_succeeded_result_not_retained: ${error instanceof Error ? error.message : String(error)}`,
      metadata: { ...metadata, retentionFailed: true, ...(options?.returnReader ? { error: true } : {}) },
    };
  }
}
