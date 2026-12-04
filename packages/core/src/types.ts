import type { AssistantMessage, ToolCallBlock, UserMessage } from "@diligent/protocol";
import type { FunctionToolDefinition } from "./llm/types";

// Re-exports from protocol (canonical source of truth per ARCHITECTURE.md)
export type {
  AssistantMessage,
  AssistantMessageTiming,
  ContentBlock,
  ImageBlock,
  LocalImageBlock,
  StopReason,
  TextBlock,
  ThinkingBlock,
  ToolCallBlock,
  Usage,
  UserMessage,
} from "@diligent/protocol";

// Core-owned types: ToolResultMessage uses a weaker render type (ToolRenderPayloadLike)
// to decouple tool implementations from the full protocol render block schema.
export interface ToolRenderPayloadLike {
  inputSummary?: string;
  outputSummary?: string;
  blocks: unknown[];
}

export interface ToolResultMessage {
  role: "tool_result";
  toolCallId: string;
  toolName: string;
  responsesItemType?: ToolCallBlock["responsesItemType"];
  output: string;
  outputImages?: import("@diligent/protocol").ImageBlock[];
  loadedTools?: FunctionToolDefinition[];
  isError: boolean;
  timestamp: number;
  render?: ToolRenderPayloadLike;
  metadata?: Record<string, unknown>;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;
