// @summary Preserve complete public bytes once while independently budgeting the caller's presentation

import type { ExecuteToolOptions } from "./executor";
import { interruptibleBytes } from "./result-bytes";
import type { ToolContext, ToolResult } from "./types";

function prefix(text: string, limit: number): string {
  if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
  const bytes = Buffer.allocUnsafe(limit);
  return bytes.toString("utf8", 0, bytes.write(text, 0, limit, "utf8"));
}

/** Buffer only the inline window. On overflow, replay that window then continue pulling from the producer. */
async function probe(source: AsyncIterable<Uint8Array>, limit: number, signal: AbortSignal) {
  const iter = interruptibleBytes(source, signal);
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await iter.next();
      if (next.done) return { text: Buffer.concat(chunks, length).toString("utf8") };
      const chunk = next.value;
      if (length + chunk.length > limit) {
        async function* replay() {
          yield* chunks;
          yield chunk;
          while (true) {
            signal.throwIfAborted();
            const step = await iter.next();
            if (step.done) return;
            yield step.value;
          }
        }
        return { stream: replay(), close: () => iter.return(undefined) };
      }
      if (chunk.length) {
        chunks.push(Buffer.from(chunk));
        length += chunk.length;
      }
    }
  } catch (e) {
    await iter.return(undefined);
    throw e;
  }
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
  if (!store || !ctx.sessionId) {
    if (options?.returnReader || (result.publicPayload && typeof result.publicPayload.source !== "string"))
      return { output: "producer_succeeded_result_not_retained: no session result store", metadata: { error: true } };
    return;
  }
  if (!options?.returnReader && bytes <= maxBytes && !historyOnly && !result.publicPayload) return;
  const { publicPayload, render: _render, ...rest } = result;
  const metadata = { ...result.metadata };
  if (metadata.result === result.output || metadata.result === publicPayload?.source) delete metadata.result;
  if (metadata.mcpServer && metadata.mcpTool) delete metadata.mcpResult;
  const mediaType = publicPayload?.mediaType ?? "text/plain";
  const textLike = mediaType.startsWith("text/") || /(?:\/|\+)json(?:;|$)/i.test(mediaType);
  let source = publicPayload?.source ?? result.output;
  let preview = prefix(result.output, Math.min(4096, maxBytes));
  let close: (() => unknown) | undefined;
  try {
    if (
      !options?.returnReader &&
      publicPayload &&
      textLike &&
      bytes <= maxBytes &&
      !historyOnly &&
      publicPayload.sourceCompleteness !== "partial"
    ) {
      const limit = Math.min(maxBytes, historyLimit ?? maxBytes);
      if (typeof source === "string") {
        if (Buffer.byteLength(source) <= limit) return result;
      } else {
        const probed = await probe(source, limit, ctx.signal);
        if (probed.text !== undefined) return { ...rest, render: result.render, output: probed.text };
        source = probed.stream!;
        close = probed.close;
      }
    }
    const descriptor = await store.retain(
      ctx.sessionId,
      source,
      mediaType,
      ctx.signal,
      publicPayload?.sourceCompleteness ?? (metadata.truncated ? "partial" : "complete"),
    );
    ctx.branchAccess?.resultRefs.add(descriptor.ref);
    if (publicPayload && textLike) {
      if (typeof source === "string") preview = prefix(source, Math.min(4096, maxBytes));
      else {
        const page = await store.page(ctx.sessionId, descriptor.ref, { byteMode: true }, ctx.signal);
        if (typeof page.value === "string")
          preview = new TextDecoder().decode(Buffer.from(page.value, "base64").subarray(0, Math.min(4096, maxBytes)), {
            stream: !page.complete || descriptor.byteLength > Math.min(4096, maxBytes),
          });
      }
    }
    const notice = `Result ${descriptor.ref} (${descriptor.byteLength} bytes, ${mediaType}, ${descriptor.sourceCompleteness}). Inspect with read_result.`;
    const inlineGuest =
      options?.historyLimit !== undefined &&
      bytes <= maxBytes &&
      !options.returnReader &&
      (!publicPayload || (typeof source === "string" && Buffer.byteLength(source) <= maxBytes));
    const shownBytes = Buffer.byteLength(preview);
    let output = result.output;
    if (!inlineGuest)
      output = `${preview}\n${descriptor.byteLength > shownBytes ? "[Preview: start of result] " : ""}${notice}`;
    return {
      ...rest,
      output,
      metadata: {
        ...metadata,
        retainedResult: {
          ...descriptor,
          preview: textLike ? { kind: "prefix", byteLength: shownBytes } : { kind: "description" },
        },
        ...(bytes > maxBytes ? { truncated: true, truncatedFrom: { bytes } } : {}),
      },
    };
  } catch (error) {
    return {
      ...rest,
      output: `${preview}\nproducer_succeeded_result_not_retained: ${error instanceof Error ? error.message : String(error)}`,
      metadata: { ...metadata, retentionFailed: true, ...(options?.returnReader ? { error: true } : {}) },
    };
  } finally {
    await close?.();
  }
}
