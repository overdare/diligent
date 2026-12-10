// @summary Branch-local tool discoveries and retained result references, reconstructed from structured records only
import type { Message } from "../types";

export class BranchToolAccess {
  readonly discovered = new Set<string>();
  readonly resultRefs = new Set<string>();

  constructor(messages: Iterable<Message> = []) {
    for (const message of messages) this.record(message);
  }

  record(message: Message): void {
    if (message.role === "assistant" && message.providerState?.provider === "anthropic") {
      for (const { block } of message.providerState.toolSearchBlocks) {
        if (block.type === "tool_search_tool_result" && block.content.type === "tool_search_tool_search_result") {
          for (const ref of block.content.tool_references) this.discovered.add(ref.tool_name);
        }
      }
    }
    if (message.role !== "tool_result") return;
    if (!message.isError && message.toolName === "tool_search") {
      for (const tool of message.loadedTools ?? []) this.discovered.add(tool.name);
    }
    this.recordMetadata(message.metadata);
    const refs = message.metadata?.retainedRefs;
    if (Array.isArray(refs)) for (const ref of refs) if (typeof ref === "string") this.resultRefs.add(ref);
  }

  private recordMetadata(metadata?: Record<string, unknown>): void {
    const descriptor = metadata?.retainedResult;
    if (descriptor && typeof descriptor === "object" && "ref" in descriptor && typeof descriptor.ref === "string")
      this.resultRefs.add(descriptor.ref);
  }
}
