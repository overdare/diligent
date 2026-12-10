// @summary Executes tool calls with parameter validation and auto-truncation
import type { RetainedResult } from "@diligent/protocol";
import type { ZodIssue } from "zod";
import type { ToolCallBlock } from "../types";
import { dropEmptyOptionals } from "./empty-arguments";
import { deliverRetained } from "./retained-output";
import {
  MAX_OUTPUT_BYTES,
  TRUNCATION_WARNING,
  type TruncationResult,
  truncateHead,
  truncateHeadTail,
  truncateTail,
} from "./truncation";
import type { ToolContext, ToolRegistry, ToolResult } from "./types";

export interface ResultPageOptions {
  pointer?: string;
  cursor?: string;
  byteMode?: boolean;
  items?: boolean;
}

export interface RetainedResultStore {
  retain(
    sessionId: string,
    source: string | AsyncIterable<Uint8Array>,
    mediaType: string,
    signal: AbortSignal,
    sourceCompleteness: "complete" | "partial",
  ): Promise<RetainedResult>;
  page(
    sessionId: string,
    ref: string,
    options: ResultPageOptions,
    signal: AbortSignal,
  ): Promise<{ value: unknown; cursor?: string; complete: boolean }>;
  exportTo(sessionId: string, ref: string, cwd: string, relativePath: string, signal: AbortSignal): Promise<void>;
  /** Optional when the host manages retention independently of thread deletion. */
  removeSession?(sessionId: string): Promise<void>;
}

/** Filesystem adapter for persisting a full tool output when core truncates the returned payload. */
export interface ToolOutputFileStore {
  save(output: string): Promise<string>;
  results?: RetainedResultStore;
}

export interface ExecuteToolOptions {
  outputStore?: ToolOutputFileStore;
  returnReader?: boolean;
  historyLimit?: number;
  /**
   * Caller-imposed byte cap that replaces the result's model-facing cap (`ToolResult.maxOutputBytes` or
   * MAX_OUTPUT_BYTES). Code mode passes a larger cap so scripts receive complete nested outputs.
   */
  maxOutputBytes?: number;
}

export async function executeTool(
  registry: ToolRegistry,
  toolCall: ToolCallBlock,
  ctx: ToolContext,
  options?: ExecuteToolOptions,
): Promise<ToolResult> {
  const tool = registry.get(toolCall.name);
  if (!tool) {
    return { output: `Error: Unknown tool "${toolCall.name}"`, metadata: { error: true } };
  }
  if (options?.returnReader && (!options.outputStore?.results || !ctx.sessionId)) {
    return { output: "result_unavailable: no session result store; tool not called", metadata: { error: true } };
  }

  const input = dropEmptyOptionals(tool.parameters, toolCall.input, tool.preserveEmptyArgs);

  let args: unknown;
  if (tool.parseArgs) {
    try {
      args = tool.parseArgs(input);
    } catch (err) {
      return {
        output: `Error: Invalid arguments for "${toolCall.name}":\n${err instanceof Error ? err.message : String(err)}`,
        metadata: { error: true },
      };
    }
  } else {
    const parsed = tool.parameters.safeParse(input);
    if (!parsed.success) {
      return {
        output: `Error: Invalid arguments for "${toolCall.name}":\n${parsed.error.issues.map((i: ZodIssue) => `  [${i.path.join(".")}] ${i.message}`).join("\n")}`,
        metadata: { error: true },
      };
    }
    args = parsed.data;
  }

  let result: ToolResult;
  try {
    const onUpdate = ctx.onUpdate;
    if (onUpdate)
      ctx = { ...ctx, onUpdate: (partial) => onUpdate(partial.length > 4000 ? `${partial.slice(0, 4000)}…` : partial) };
    result = await tool.execute(args, ctx);
    if (result.abortRequested) ctx.abort();
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return {
      output: `Error: Tool "${toolCall.name}" threw an unexpected error: ${message}`,
      metadata: { error: true },
    };
  }

  // D025: Auto-truncation safety net (a caller cap wins over the per-result cap a tool sets).
  const maxBytes = options?.maxOutputBytes ?? result.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const bytes = Buffer.byteLength(result.output);
  if (
    options?.returnReader ||
    result.publicPayload ||
    (options?.outputStore?.results &&
      (bytes > maxBytes || (options.historyLimit !== undefined && result.output.length > options.historyLimit)))
  ) {
    const delivered = await deliverRetained(result, ctx, options, maxBytes, bytes);
    if (delivered) return delivered;
  }
  if (bytes > maxBytes) {
    const direction = result.truncateDirection ?? "tail";
    let truncated: TruncationResult;
    if (direction === "head") {
      truncated = truncateHead(result.output, maxBytes);
    } else if (direction === "head_tail") {
      truncated = truncateHeadTail(result.output, maxBytes);
    } else {
      truncated = truncateTail(result.output, maxBytes);
    }

    let savedPath: string | undefined;
    try {
      savedPath = await options?.outputStore?.save(result.output);
    } catch {
      // Full-output persistence is optional diagnostics. A usable truncated result already exists.
    }

    return {
      ...result,
      output:
        truncated.output +
        TRUNCATION_WARNING +
        (savedPath ? " Full output saved to disk." : "") +
        `\n(truncated from ${truncated.originalBytes} bytes.${savedPath ? ` Full output at: ${savedPath}` : ""})`,
      metadata: {
        ...result.metadata,
        truncated: true,
        truncatedFrom: { bytes: truncated.originalBytes },
        ...(savedPath ? { fullOutputPath: savedPath } : {}),
      },
      truncateDirection: direction,
    };
  }

  return result;
}
