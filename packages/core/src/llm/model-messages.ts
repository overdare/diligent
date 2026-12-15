// @summary Model-facing tool results for live turns, persisted history, and direct provider calls
import type { Message, ToolResultMessage } from "../types";

/** Partial images belong to the local history and UI, not the failed call's model output. */
export function toolResultForModel(message: ToolResultMessage): ToolResultMessage {
  if (!message.isError || (message.output && !message.outputImages?.length)) return message;
  const { outputImages: _images, ...result } = message;
  result.output ||= "Tool execution failed.";
  return result;
}

export function messagesForModel(messages: Message[]): Message[] {
  let projected = messages;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "tool_result") continue;
    const result = toolResultForModel(message);
    if (result === message) continue;
    if (projected === messages) projected = messages.slice();
    projected[index] = result;
  }
  return projected;
}
