// @summary Public tool definition, registry, execution, and truncation-policy boundary

export { BranchToolAccess } from "../tool/branch-access";
export { dropEmptyOptionals } from "../tool/empty-arguments";
export type { ExecuteToolOptions, ResultPageOptions, RetainedResultStore, ToolOutputFileStore } from "../tool/executor";
export { executeTool } from "../tool/executor";
export type { ObjectJsonSchema } from "../tool/input-schema";
export { toToolInputSchema } from "../tool/input-schema";
export { ToolRegistryBuilder } from "../tool/registry";
export { interruptibleBytes } from "../tool/result-bytes";
export type { TruncationResult } from "../tool/truncation";
export {
  MAX_OUTPUT_BYTES,
  shouldTruncate,
  TRUNCATION_WARNING,
  truncateHead,
  truncateHeadTail,
  truncateTail,
} from "../tool/truncation";
export type {
  NestedToolEvent,
  Tool,
  ToolContext,
  ToolExposure,
  ToolRegistry,
  ToolResult,
  ToolRunScope,
} from "../tool/types";
export type { ToolRenderPayloadLike } from "../types";
