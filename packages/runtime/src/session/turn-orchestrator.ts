// @summary Orchestrates agent run loop, steering queue, and compaction for a session

import type { CoreAgentEvent } from "@diligent/core/agent";
import {
  type Agent,
  formatSerializableErrorForLog,
  type QueuedSteeringMessage,
  toSerializableError,
  updateUserMessageContent,
} from "@diligent/core/agent";
import type { AssistantMessage, Message } from "@diligent/core/message-contract";
import {
  createStreamSessionScope,
  createStreamTurnScope,
  type StreamSessionScope,
  type StreamTurnScope,
} from "@diligent/core/provider-contract";
import { createLogger } from "@diligent/logging";
import type { PendingSteer } from "@diligent/protocol";
import { readContextPresentation } from "../agent/context-presentation";
import { RuntimeAgent } from "../agent/runtime-agent";
import type { AgentEvent } from "../agent-event";
import { calculateUsageCost } from "../cost";
import { createToolStartRenderPayload } from "../tools/render-strategies";
import { buildSessionContext, type SessionContext } from "./context-builder";
import { getSessionExecutionContext } from "./execution-context";
import { SessionInputStore } from "./input-sidecar";
import type { SessionPersistence } from "./persistence";
import type { SessionCache } from "./session-cache";
import type { SessionStateStore } from "./state-store";
import { TurnStager, type TurnStagerEventResult } from "./turn-stager";
import type {
  CompactionEntry,
  ErrorEntry,
  SessionEntry,
  SessionManagerConfig,
  SessionRunOptions,
  SessionRunOutcome,
} from "./types";
import { generateEntryId } from "./types";

const logger = createLogger({ scope: "runtime.session" });
type AgentStopReason = Extract<CoreAgentEvent, { type: "agent_end" }>["stopReason"];

function readObservedTurn(prompt: string, response?: AssistantMessage): { input?: string; output?: string } {
  const trimmed = prompt.trimStart();
  // Hosts may put attached metadata in a leading wrapper.
  const close = "\n</AttachedContext>";
  const end = trimmed.lastIndexOf(close);
  let input: string | undefined;
  if (trimmed.startsWith("<AttachedContext>")) {
    input = end === -1 ? undefined : trimmed.slice(end + close.length).trimStart();
  } else {
    input = prompt;
  }
  const output = response?.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  return { input, output };
}

export interface TurnOrchestratorContext {
  state: SessionStateStore;
  persistence: SessionPersistence;
  config: SessionManagerConfig;
  sessionCache: SessionCache;
  emit: (event: AgentEvent) => void;
  appendEntries: (entries: SessionEntry[]) => void;
  appendAndPersist: (entry: SessionEntry) => void;
  appendError: (error: ErrorEntry["error"], opts?: { fatal?: boolean; turnId?: string }) => void;
  repairEntries: () => void;
  getContext: () => Message[];
}

export class TurnOrchestrator {
  /** Cached agent instance — persists between runs for the session lifetime */
  private _agent: Agent | null = null;
  /** Track which agent instance has been restored with session history */
  private _initializedAgent: Agent | null = null;
  /** Pre-agent steering queue — drained into agent at start of run() */
  private pendingMessages: QueuedSteeringMessage[] = [];
  /** Provider resources that outlive one turn, such as a chained ChatGPT WebSocket. */
  private streamSessionScope: StreamSessionScope = createStreamSessionScope();

  constructor(private ctx: TurnOrchestratorContext) {}

  get currentAgent(): Agent | null {
    return this._agent;
  }

  /** Reset agent state when the session is re-created or resumed. */
  resetAgentState(): void {
    this._agent = null;
    this._initializedAgent = null;
    this.pendingMessages = [];
    this.disposeStreamSessionScope();
    this.streamSessionScope = createStreamSessionScope();
  }

  /** Release conversation-lifetime provider resources when the session is unloaded. */
  dispose(): void {
    this.disposeStreamSessionScope();
  }

  private disposeStreamSessionScope(): void {
    void this.streamSessionScope.dispose().catch((error) => {
      logger.warn("stream_session_scope_dispose_failed", {
        message: `[TurnOrchestrator] Failed to release provider session resources: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      });
    });
  }

  /**
   * Run the agent loop with the current session context.
   * Persists user message and agent response to session.
   */
  async runWithOutcome(userMessage: Message, options?: SessionRunOptions): Promise<SessionRunOutcome> {
    const turnScope = createStreamTurnScope({
      session: this.streamSessionScope,
      onWarning: (content) => {
        this.ctx.emit({
          type: "context_notice",
          source: "provider",
          presentation: { kind: "warning", title: "Provider warning", content },
        });
      },
    });
    try {
      const observe = this.ctx.config.runObserved;
      const prompt =
        observe && !options?.internal && !this.ctx.persistence.parentSession ? options?.observationPrompt : undefined;
      let response: AssistantMessage | undefined;
      let captureResponse: ((message: AssistantMessage | undefined) => void) | undefined;
      if (prompt !== undefined) {
        captureResponse = (message) => {
          response = message;
        };
      }
      // biome-ignore lint/plugin/no-tiny-function: the same thunk is handed to the observer or run directly
      const run = () => this.runInternal(userMessage, { ...options, turnScope }, captureResponse);
      let runOutcome: Promise<SessionRunOutcome>;
      if (observe) {
        runOutcome = observe(
          {
            sessionId: this.ctx.persistence.sessionId,
            rootSessionId: getSessionExecutionContext()?.rootSessionId,
            userId: this.ctx.config.getUserId?.(),
            ...(prompt !== undefined && {
              readTurnContent: () => readObservedTurn(prompt, response),
            }),
          },
          run,
        );
      } else {
        runOutcome = run();
      }
      return await runOutcome;
    } finally {
      await turnScope.dispose();
    }
  }

  private async runInternal(
    userMessage: Message,
    options: SessionRunOptions & { turnScope: StreamTurnScope },
    captureResponse?: (response: AssistantMessage | undefined) => void,
  ): Promise<SessionRunOutcome> {
    this.emitBusyStatus();

    const prepared = await this.prepareRun(userMessage, options.userMessageId, options.internal);
    const { unsubscribe, getCurrentTurnId, getLastAgentError, getAgentStopReason } = this.subscribeRunEvents(
      prepared,
      captureResponse,
    );

    let outcome: SessionRunOutcome;
    try {
      await this.executeRun(prepared.agent, userMessage, options.signal, options.turnScope);
      this.commitRun(prepared.turnStager);
      if (getAgentStopReason() === "interrupted" || options.signal?.aborted) {
        outcome = { status: "interrupted" };
      } else {
        outcome = { status: "completed" };
      }
    } catch (err) {
      const error = this.handleRunError(err, prepared.turnStager, getCurrentTurnId(), getLastAgentError());
      outcome = { status: "failed", error };
    } finally {
      this.finishRun(unsubscribe);
    }

    if (outcome.status !== "failed") {
      await this.ctx.config.onStop?.(this.ctx.getContext());
    }

    return outcome;
  }

  async compactNow(): Promise<{
    compacted: boolean;
    entryCount: number;
    tokensBefore: number;
    tokensAfter: number;
    summary: string;
  }> {
    await this.ctx.persistence.waitForWrites();
    const context = buildSessionContext(this.ctx.state.getCommittedEntries(), this.ctx.state.getCommittedLeafId(), {});
    const compactionConfig = this.ctx.config.compaction ?? {
      enabled: true,
      reservePercent: 16,
      timeoutMs: 180_000,
    };

    const agentResult = this.resolveAgent();
    const agent = agentResult instanceof Promise ? await agentResult : agentResult;
    await this.restoreAgent(agent, context);
    // Manual compaction itself is not gated by `enabled` (it is an explicit request), but the
    // flag must survive this overwrite so automatic compaction stays disabled afterwards.
    agent.setCompactionConfig({
      enabled: compactionConfig.enabled,
      reservePercent: compactionConfig.reservePercent,
      timeoutMs: compactionConfig.timeoutMs,
    });
    this._initializedAgent = agent;

    const unsub = agent.agentStream.subscribe((event: CoreAgentEvent) => {
      if (event.type !== "context_injected") {
        this.ctx.emit(this.enrichEvent(event, agent));
      }
      if (event.type === "compaction_end") {
        this.persistCompactionEntry(event);
      }
    });

    let compactionResult: Awaited<ReturnType<Agent["compact"]>>;
    try {
      compactionResult = await agent.compact();
    } finally {
      unsub();
    }

    await this.ctx.persistence.waitForWrites();
    return {
      compacted: compactionResult.compacted,
      entryCount: this.ctx.state.entryCount,
      tokensBefore: compactionResult.tokensBefore,
      tokensAfter: compactionResult.tokensAfter,
      summary: compactionResult.compacted ? "Compacted" : "",
    };
  }

  /** Queue a steering message. If agent is active, steers directly; otherwise queues locally. */
  steer(message: Message | string, id?: string): string {
    let msg: Message;
    if (typeof message === "string") {
      msg = {
        role: "user",
        content: message,
        timestamp: Date.now(),
      };
    } else {
      msg = message;
    }
    const steerId = id ?? `steer-${generateEntryId()}`;
    if (this._agent) {
      return this._agent.steer(msg, steerId);
    } else {
      this.pendingMessages.push({ id: steerId, message: msg });
      return steerId;
    }
  }

  /** Aborts the active agent's running tool batch so queued steering is delivered on its next turn. */
  interruptTools(): void {
    this._agent?.interruptTools();
  }

  cancelPendingMessage(id: string): boolean {
    if (this._agent?.cancelPendingMessage(id)) return true;
    const index = this.pendingMessages.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    this.pendingMessages.splice(index, 1);
    return true;
  }

  updatePendingMessage(id: string, content: string): boolean {
    if (this._agent?.updatePendingMessage(id, content)) return true;
    const msg = this.pendingMessages.find((entry) => entry.id === id)?.message;
    if (msg?.role !== "user") return false;
    msg.content = updateUserMessageContent(msg.content, content);
    return true;
  }

  getPendingSteers(): PendingSteer[] {
    const agentMessages = this._agent?.getPendingSteeringMessages() ?? [];
    return [...agentMessages, ...this.pendingMessages].map(({ id, message }) => {
      let attachments: {
        type: "local_image";
        path: string;
        mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
        fileName?: string | undefined;
      }[];
      if (message.role === "user" && Array.isArray(message.content)) {
        attachments = message.content.filter((block) => block.type === "local_image");
      } else {
        attachments = [];
      }
      return { id, content: getUserMessageText(message) ?? "", ...(attachments.length > 0 ? { attachments } : {}) };
    });
  }

  /** Check if pending messages exist (steering or follow-up). */
  hasPendingMessages(): boolean {
    if (this._agent) return this._agent.hasPendingMessages();
    return this.pendingMessages.length > 0;
  }

  /** Pop any undrained pending messages (from agent queue or pre-agent queue). Returns null if empty. */
  popPendingMessages(): string[] | null {
    const msgs: Message[] = [];

    if (this._agent) {
      msgs.push(...this._agent.drainPendingMessages().map((entry) => entry.message));
    }

    msgs.push(...this.pendingMessages.splice(0).map((entry) => entry.message));

    if (msgs.length === 0) return null;
    return msgs.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : ""));
  }

  private emitBusyStatus(): void {
    this.ctx.emit({ type: "status_change", status: "busy" });
  }

  private async prepareRun(
    userMessage: Message,
    userMessageId?: string,
    internal?: { source: string },
  ): Promise<{ agent: Agent; turnStager: TurnStager }> {
    this.ctx.repairEntries();

    const context = buildSessionContext(this.ctx.state.getCommittedEntries(), this.ctx.state.getCommittedLeafId(), {});
    const turnStager = new TurnStager(this.ctx.state.getCommittedLeafId(), userMessage, userMessageId, internal);
    const snapshot = turnStager.getSnapshot();
    this.ctx.state.setPending(snapshot.entries, snapshot.leafId);

    const agentResult = this.resolveAgent();
    const agent = agentResult instanceof Promise ? await agentResult : agentResult;
    this._agent = agent;

    agent.setSessionId(this.ctx.persistence.sessionId);

    for (const { id, message } of this.pendingMessages.splice(0)) {
      agent.steer(message, id);
    }

    // Always forward the config — an explicit enabled:false must reach the agent, otherwise its
    // built-in default compaction config stays active and the flag silently does nothing.
    const compactionConfig = this.ctx.config.compaction;
    if (compactionConfig) {
      agent.setCompactionConfig({
        enabled: compactionConfig.enabled,
        reservePercent: compactionConfig.reservePercent,
        timeoutMs: compactionConfig.timeoutMs,
      });
    }

    if (agent !== this._initializedAgent) {
      await this.restoreAgent(agent, context);
      this._initializedAgent = agent;
    }

    return { agent, turnStager };
  }

  private async restoreAgent(agent: Agent, context: SessionContext): Promise<void> {
    const store = new SessionInputStore(this.ctx.config.paths.sessions, this.ctx.persistence.sessionId, this.ctx.state);
    await agent.restoreInputPreviews(store, await store.load(context.providerMessages));
    if (agent instanceof RuntimeAgent) {
      const history = this.ctx.state
        .getPathEntries()
        .values()
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message);
      agent.restoreCompactionState(context.providerMessages, context.compactionSummary, history);
    } else {
      agent.restoreCompactionState(context.providerMessages, context.compactionSummary);
    }
  }

  private subscribeRunEvents(
    prepared: { agent: Agent; turnStager: TurnStager },
    captureResponse?: (response: AssistantMessage | undefined) => void,
  ): {
    unsubscribe: () => void;
    getCurrentTurnId: () => string | undefined;
    getLastAgentError: () => { error: ErrorEntry["error"]; fatal: boolean } | undefined;
    getAgentStopReason: () => AgentStopReason | undefined;
  } {
    const { agent, turnStager } = prepared;
    let currentTurnId: string | undefined;
    let lastAgentError: { error: ErrorEntry["error"]; fatal: boolean } | undefined;
    let agentStopReason: AgentStopReason | undefined;

    const unsubscribe = agent.subscribe((event: CoreAgentEvent) => {
      if (event.type === "turn_start") currentTurnId = event.turnId;
      if (event.type === "agent_end") agentStopReason = event.stopReason;
      if (event.type === "steering_injected") {
        captureResponse?.(undefined);
        captureResponse = undefined;
      }
      if (event.type === "message_end") {
        captureResponse?.(event.message.stopReason === "end_turn" ? event.message : undefined);
      }
      if (event.type === "error") {
        lastAgentError = { error: event.error, fatal: event.fatal };
      }
      if (event.type === "usage") {
        this.ctx.sessionCache.handleUsage(this.ctx.persistence.sessionId, event.usage);
      }
      if (event.type === "prompt_signature") {
        this.ctx.sessionCache.handlePromptSignature(this.ctx.persistence.sessionId, event.hashes);
      }

      const staged = turnStager.handleEvent(event);
      if (event.type === "context_injected") {
        for (const injection of event.injections) {
          const presentation = readContextPresentation(injection.metadata);
          if (presentation) {
            this.ctx.emit({ type: "context_notice", source: injection.source, presentation });
          }
        }
      } else {
        this.ctx.emit(this.enrichEvent(event, agent, staged));
      }

      if (shouldFlushTurnProgress(event)) {
        this.flushTurnProgress(turnStager);
      }

      const snapshot = turnStager.getSnapshot();
      this.ctx.state.setPending(snapshot.entries, snapshot.leafId);
    });

    return {
      unsubscribe,
      getCurrentTurnId: () => currentTurnId,
      getLastAgentError: () => lastAgentError,
      getAgentStopReason: () => agentStopReason,
    };
  }

  private async executeRun(
    agent: Agent,
    userMessage: Message,
    signal: AbortSignal | undefined,
    turnScope: StreamTurnScope,
  ): Promise<void> {
    await agent.prompt(userMessage, signal, { turnScope });
  }

  private commitRun(turnStager: TurnStager): void {
    this.ctx.appendEntries(turnStager.flushPendingEntries());
  }

  private handleRunError(
    err: unknown,
    turnStager: TurnStager,
    turnId?: string,
    agentError?: { error: ErrorEntry["error"]; fatal: boolean },
  ): ErrorEntry["error"] {
    const pendingEntries = turnStager.flushPendingEntries();
    this.ctx.appendEntries(pendingEntries);
    this._initializedAgent = null;
    const serializable = agentError?.error ?? toSerializableError(err);
    const lastPersisted = summarizeLastPersistedMessage(this.ctx.state.getCommittedEntries());
    // Structured, content-free run context for diagnostics sinks (Sentry tags): which
    // provider/model failed and how big the turn was. Never put conversation content here.
    let runContext:
      | {
          provider: "anthropic" | "openai" | "chatgpt" | "gemini" | "vertex" | "zai-coding-plan";
          modelId: string;
          toolCount: number;
          entryCount: number;
        }
      | undefined;
    if (this._agent) {
      runContext = {
        provider: this._agent.model.provider,
        modelId: this._agent.model.modelId,
        toolCount: this._agent.tools.length,
        entryCount: this.ctx.state.entryCount,
      };
    }
    logger.error("run_failed", {
      sessionId: this.ctx.persistence.sessionId,
      turnId,
      message: `[SessionManager] Run error session=${this.ctx.persistence.sessionId} ${formatSerializableErrorForLog(serializable)} lastPersisted=${lastPersisted}`,
      error: err,
      fields: { lastPersisted, serializedError: serializable, runContext },
    });
    this.ctx.appendError(serializable, { fatal: false, turnId });
    return serializable;
  }

  private finishRun(unsubscribe: () => void): void {
    this.ctx.state.clearPending();
    unsubscribe();
  }

  private persistCompactionEntry(event: Extract<CoreAgentEvent, { type: "compaction_end" }>): void {
    const entry: CompactionEntry = {
      type: "compaction",
      id: generateEntryId(),
      parentId: this.ctx.state.getCommittedLeafId(),
      timestamp: new Date().toISOString(),
      summary: event.summary,
      displaySummary: "Compacted",
      preservedToolSearchCallId: event.preservedToolSearchCallId,
      compactionSummary: event.compactionSummary,
      tokensBefore: event.tokensBefore,
      tokensAfter: event.tokensAfter,
    };
    this.ctx.appendAndPersist(entry);
  }

  private flushTurnProgress(turnStager: TurnStager): void {
    const entries = turnStager.flushPendingEntries();
    if (entries.length === 0) return;
    this.ctx.appendEntries(entries);
    this.ctx.state.clearPending();
  }

  private enrichEvent(event: CoreAgentEvent, agent: Agent, staged?: TurnStagerEventResult): AgentEvent {
    if (event.type === "usage") {
      return { ...event, cost: calculateUsageCost(agent.model, event.usage) };
    }
    if (event.type === "tool_start") {
      return {
        ...event,
        render: createToolStartRenderPayload(event.toolName, event.input),
      };
    }
    if (
      (event.type === "message_start" ||
        event.type === "message_delta" ||
        event.type === "message_discarded" ||
        event.type === "message_end") &&
      staged?.messageId
    ) {
      return { ...event, itemId: staged.messageId };
    }
    if (event.type === "steering_injected") {
      return { ...event, messageIds: staged?.messageIds ?? [] };
    }
    return event as AgentEvent;
  }

  /**
   * Resolve the agent. When the factory returns a Promise, this returns a Promise.
   * When it returns synchronously, this returns synchronously.
   */
  private resolveAgent(): Agent | Promise<Agent> {
    return typeof this.ctx.config.agent === "function" ? this.ctx.config.agent() : this.ctx.config.agent;
  }
}

function getUserMessageText(message: Message): string | undefined {
  if (message.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function summarizeLastPersistedMessage(entries: SessionEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "tool_result") {
      return `tool_result:${message.toolName}:error=${message.isError}`;
    }
    if (message.role === "assistant") {
      const blockTypes = message.content.map((block) => block.type).join(",") || "-";
      return `assistant:stop=${message.stopReason}:blocks=${blockTypes}`;
    }
    if (message.role === "user") {
      return "user";
    }
  }
  return "none";
}

function shouldFlushTurnProgress(event: CoreAgentEvent): boolean {
  return (
    event.type === "turn_start" ||
    (event.type === "message_end" && event.message.stopReason === "tool_use") ||
    (event.type === "tool_end" && !event.parentToolCallId)
  );
}
