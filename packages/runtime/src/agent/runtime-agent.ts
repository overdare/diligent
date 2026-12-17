// @summary RuntimeAgent — Agent subclass carrying an optional AgentRegistry for collab support

import type { AgentOptions } from "@diligent/core/agent";
import { Agent } from "@diligent/core/agent";
import type { Message } from "@diligent/core/message-contract";
import type { Model, SystemSection } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";
// type-only import to avoid circular dependency: collab/registry → agent/runtime-agent → collab/registry
import type { AgentRegistry } from "../collab/registry";
import { CodeModeSession } from "../tools/code-mode/session";
import { acceptContextInjectionMetadata } from "./context-acceptance";

export class RuntimeAgent extends Agent {
  readonly registry?: AgentRegistry;
  /** Set by the main agent's current tool catalog, never inherited by child agents. */
  recallMemory?: (prompt: string) => Promise<string | undefined>;
  /** Code mode cells and store; survives tool refreshes so yielded `exec` cells resume across turns. */
  readonly codeModeSession: CodeModeSession;

  constructor(
    model: Model,
    systemPrompt: SystemSection[],
    tools: Tool[],
    opts?: AgentOptions,
    registry?: AgentRegistry,
    codeModeSession = new CodeModeSession(),
  ) {
    super(model, systemPrompt, tools, opts);
    this.registry = registry;
    this.codeModeSession = codeModeSession;
    this.subscribe((event) => {
      if (event.type === "message_end") this.codeModeSession.observeAssistant(event.message);
      if (event.type === "tool_end") this.codeModeSession.observeSearch(event);
      if (event.type !== "context_injected") return;
      for (const injection of event.injections) acceptContextInjectionMetadata(injection.metadata);
    });
  }

  override restore(messages: Message[]): void {
    super.restore(messages);
    this.codeModeSession.restoreToolHistory(messages);
  }

  override restoreCompactionState(
    messages: Message[],
    summary?: Record<string, unknown>,
    history: Iterable<Message> = messages,
  ): void {
    super.restoreCompactionState(messages, summary);
    this.codeModeSession.restoreToolHistory(history);
  }
}
