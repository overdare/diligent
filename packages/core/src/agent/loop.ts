// @summary Agent loop coordinating compaction, streaming, tools, and loop safety

import type { Logger } from "@diligent/logging";
import type { LocalImageLoader } from "../llm/image-io";
import type { NativeCompactFn } from "../llm/provider/native-compaction";
import type { StreamTurnScope } from "../llm/turn-scope";
import type { Model, StreamFunction, SystemSection, ThinkingEffort } from "../llm/types";
import { ProviderError, ProviderErrorType } from "../llm/types";
import type { ToolOutputFileStore } from "../tool/executor";
import type { Tool, ToolRunScope } from "../tool/types";
import type { AssistantMessage, Message, ToolCallBlock } from "../types";
import { getModelVisibleTools, streamAssistantMessage } from "./assistant";
import { getCompactionDecision, runCompaction } from "./compaction";
import { checkpointTokens, type InputPreviews, inputBudget } from "./input-budget";
import type { AgentLoopHookDispatcher } from "./loop-hooks";
import { runToolCalls } from "./tool";
import type { AgentStopReason, AgentStream, CompactionConfig, QueuedSteeringMessage } from "./types";
import { DoomLoopDetector } from "./util/doom-loop";
import { toSerializableError } from "./util/errors";

// Internal fully-resolved config for one loop run
interface LoopConfig {
  model: Model;
  systemPrompt: SystemSection[];
  tools: Tool[];
  effort: ThinkingEffort;
  fastMode?: boolean;
  compaction?: CompactionConfig;
  localImageLoader?: LocalImageLoader;
}

export interface LoopRuntime {
  config: LoopConfig;
  streamFunction: StreamFunction;
  llmCompactionFn?: NativeCompactFn;
  stream: AgentStream;
  logger: Logger;
  turnScope: StreamTurnScope;
  sessionId?: string;
  compactionSummary?: Record<string, unknown>;
  loopHooks: AgentLoopHookDispatcher;
  toolOutputStore?: ToolOutputFileStore;
  inputPreviews: InputPreviews;
  hooks: {
    drainSteeringMessages: () => QueuedSteeringMessage[];
    steeringSignal: () => AbortSignal;
    preserveSteeringOnFailure?: () => void;
    /** Receives an abort for the tool batch about to run; aborting it ends only that batch, not the loop. */
    beginToolBatch?: (abort: () => void) => void;
    endToolBatch?: () => void;
  };
}

type LoopRequest = {
  inputPreviews: InputPreviews;
  config: LoopConfig;
  streamFunction: StreamFunction;
  llmCompactionFn?: NativeCompactFn;
  logger: Logger;
  turnScope: StreamTurnScope;
  sessionId?: string;
  signal?: AbortSignal;
  compactionSummary?: Record<string, unknown>;
  /** Set after a proactive compaction fails so later turns in this run do not pay for it again. */
  proactiveCompactionFailed?: boolean;
};

export async function runAgentLoop(
  history: Message[],
  userMessage: Message,
  runtime: LoopRuntime,
  userSignal?: AbortSignal,
): Promise<{
  messages: Message[];
  compactionSummary?: Record<string, unknown>;
}> {
  const { config, streamFunction, stream, hooks } = runtime;
  const toolAbortController = new AbortController();
  const signal = AbortSignal.any([toolAbortController.signal, userSignal].filter((s): s is AbortSignal => s != null));
  const run = createRunScope(signal);

  const loopRequest = {
    inputPreviews: runtime.inputPreviews,
    freshStart: history.length,
    config,
    streamFunction,
    llmCompactionFn: runtime.llmCompactionFn,
    logger: runtime.logger,
    turnScope: runtime.turnScope,
    sessionId: runtime.sessionId,
    signal,
    compactionSummary: runtime.compactionSummary,
  };
  const conversation = [...history];
  const doomLoopTracker = new DoomLoopDetector();
  const { toolRegistry } = runtime.turnScope;
  for (const tool of config.tools) toolRegistry.set(tool.name, tool);
  const providerStream = streamFunction;
  let itemCounter = 0;
  let turnNumber = 0;
  let consecutiveSearchPauses = 0;
  let stopReason: AgentStopReason = "completed";

  stream.emit({ type: "agent_start" });

  try {
    const compactedBeforePrompt = await compactIfNeeded(
      conversation,
      loopRequest,
      stream,
      [...conversation, userMessage],
      [userMessage],
    );
    if (!compactedBeforePrompt) {
      conversation.push(userMessage);
    }
    const freshUserIndex = conversation.length - 1;
    runtime.loopHooks.onPromptStart(conversation);

    while (true) {
      if (signal?.aborted) {
        break;
      }

      const continuingNativeSearch = consecutiveSearchPauses > 0;
      const turnId = `turn-${++turnNumber}`;
      let justCompacted = turnNumber === 1 && compactedBeforePrompt;
      if (turnNumber > 1 && !continuingNativeSearch) {
        justCompacted = await compactIfNeeded(conversation, loopRequest, stream);
      }
      loopRequest.freshStart = turnNumber === 1 ? freshUserIndex : conversation.length;
      stream.emit({ type: "turn_start", turnId });

      if (!continuingNativeSearch) {
        const steering = hooks.drainSteeringMessages();
        if (steering.length > 0) {
          const steeringMessages = steering.map((entry) => entry.message);
          conversation.push(...steeringMessages);
          stream.emit({
            type: "steering_injected",
            messageCount: steering.length,
            messages: steeringMessages,
            steerIds: steering.map((entry) => entry.id),
          });
        }

        const contextInjections = runtime.loopHooks.beforeTurn({
          messages: conversation,
          turnId,
          compactedThisTurn: justCompacted,
        });
        if (contextInjections.length > 0) {
          const injections = contextInjections.map((injection) => ({
            source: injection.source,
            message: { role: "user" as const, content: injection.content, timestamp: Date.now() },
            metadata: injection.metadata,
          }));
          conversation.push(...injections.map((injection) => injection.message));
          stream.emit({ type: "context_injected", injections });
        }
      }

      let retriedAfterContextOverflow = false;
      let assistantMessage: AssistantMessage | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          assistantMessage = await streamAssistantMessage(
            conversation,
            loopRequest,
            { tools: config.tools, systemPrompt: config.systemPrompt, providerStream },
            stream,
            () => `item-${++itemCounter}`,
          );
          break;
        } catch (err) {
          const isContextOverflow = err instanceof ProviderError && err.errorType === ProviderErrorType.ContextOverflow;
          if (!isContextOverflow || retriedAfterContextOverflow || continuingNativeSearch) throw err;
          let compacted = false;
          try {
            compacted = await compactAfterContextOverflow(
              conversation,
              loopRequest,
              stream,
              turnNumber === 1 ? conversation.length - freshUserIndex : 0,
            );
          } catch (failure) {
            if (!(failure instanceof ProviderError) || failure.errorType !== ProviderErrorType.ContextOverflow) {
              throw err;
            }
          }
          if (compacted) {
            loopRequest.freshStart = turnNumber === 1 ? conversation.indexOf(userMessage) : conversation.length;
          } else {
            if (config.compaction?.enabled === false || signal.aborted) throw err;
            if (!(await runtime.inputPreviews.recover(conversation, config.model, loopRequest.freshStart))) throw err;
          }
          retriedAfterContextOverflow = true;
        }
      }
      if (!assistantMessage) {
        throw new Error("Assistant message was not produced");
      }
      conversation.push(assistantMessage);

      stream.emit({ type: "usage", usage: assistantMessage.usage });

      const toolCalls = assistantMessage.content.filter((block): block is ToolCallBlock => block.type === "tool_call");
      const pausedNativeSearch =
        config.model.provider === "anthropic" &&
        assistantMessage.providerState?.provider === "anthropic" &&
        assistantMessage.providerState.paused === true &&
        assistantMessage.providerState.toolSearchBlocks.length > 0 &&
        toolCalls.length === 0;
      // An interrupt (Agent.interruptTools) aborts only this batch; the loop continues and the next turn
      // injects the steering that triggered it.
      const batchAbortController = new AbortController();
      if (!pausedNativeSearch) hooks.beginToolBatch?.(() => batchAbortController.abort());
      const { executions } = await runToolCalls(
        toolCalls,
        AbortSignal.any([signal, batchAbortController.signal]),
        toolRegistry,
        stream,
        () => `item-${++itemCounter}`,
        () => toolAbortController.abort(),
        runtime.toolOutputStore,
        runtime.sessionId,
        run.scope,
        hooks.steeringSignal(),
      ).finally(() => {
        if (!pausedNativeSearch) hooks.endToolBatch?.();
      });

      // Always record tool results — including when the turn was aborted. Every
      // tool_use must be paired with its tool_result, otherwise the next request
      // sends an orphaned tool_use and the provider rejects the whole conversation
      // (e.g. Anthropic 400 "tool_use ids were found without tool_result blocks").
      for (const execution of executions) {
        conversation.push(execution.toolResult);
        runtime.loopHooks.onToolResult({
          turnId,
          toolCall: execution.toolCall,
          result: execution.toolResult,
        });
        doomLoopTracker.record(execution.toolCall.name, execution.toolCall.input);
      }

      const doomLoop = doomLoopTracker.check();
      if (doomLoop.detected && !pausedNativeSearch) {
        conversation.push({
          role: "user",
          content: `[WARNING: Doom loop detected — tool "${doomLoop.toolName}" is being called in a repeating pattern (length ${doomLoop.patternLength}). Try a different approach.]`,
          timestamp: Date.now(),
        });
      }

      runtime.loopHooks.afterTurn({
        turnId,
        message: assistantMessage,
        toolResults: executions.map((execution) => execution.toolResult),
      });

      stream.emit({
        type: "turn_end",
        turnId,
        message: assistantMessage,
        toolResults: executions.map((execution) => execution.toolResult),
      });

      consecutiveSearchPauses = pausedNativeSearch ? consecutiveSearchPauses + 1 : 0;
      if (!signal.aborted && consecutiveSearchPauses >= 5) {
        throw new Error("Anthropic tool search continuation limit reached");
      }
      const endTurn =
        (!pausedNativeSearch && toolCalls.length === 0) || executions.some((execution) => execution.endTurn);
      if (signal.aborted || (endTurn && !hooks.steeringSignal().aborted)) break;
    }
  } catch (err) {
    if (!userSignal?.aborted) {
      if (consecutiveSearchPauses > 0) hooks.preserveSteeringOnFailure?.();
      stopReason = "failed";
      stream.emit({ type: "error", error: toSerializableError(err), fatal: true });
      throw err;
    }
    stopReason = "interrupted";
  } finally {
    // Tools may keep working after they return (yielded code mode cells). Stop new work and let in-flight
    // work settle, so none of this run's events follow agent_end.
    await run.close();
    if (stopReason !== "failed" && signal.aborted) {
      stopReason = "interrupted";
    }
    stream.emit({ type: "agent_end", messages: conversation, stopReason });
  }

  return {
    messages: conversation,
    compactionSummary: loopRequest.compactionSummary,
  };
}

function createRunScope(signal: AbortSignal): { scope: ToolRunScope; close: () => Promise<void> } {
  const closing = new AbortController();
  const tracked = new Set<Promise<void>>();
  return {
    scope: {
      signal,
      closing: closing.signal,
      track(work) {
        const settled: Promise<void> = work.then(
          () => {},
          () => {},
        );
        tracked.add(settled);
        void settled.then(() => tracked.delete(settled));
      },
    },
    async close() {
      closing.abort();
      while (tracked.size > 0) await Promise.all(tracked);
    },
  };
}

async function compactIfNeeded(
  messages: Message[],
  request: LoopRequest,
  stream: AgentStream,
  decisionMessages: Message[] = messages,
  preservedMessages: Message[] = [],
): Promise<boolean> {
  const config = request.config.compaction;
  if (!config || config.enabled === false) {
    return false;
  }

  const { model, systemPrompt, tools } = request.config;
  let decision = getCompactionDecision(
    request.inputPreviews.project(decisionMessages),
    model.contextWindow,
    config.reservePercent,
    model.provider,
  );
  if (!decision.shouldCompact || request.proactiveCompactionFailed) return false;

  // Do not compact a reusable prefix just because the new prompt cannot fit alongside it.
  if (preservedMessages.length && messages.length) {
    const budget = inputBudget(model, systemPrompt, getModelVisibleTools(model, tools, messages));
    const remaining = budget - checkpointTokens(request.compactionSummary);
    if (decision.estimatedTokens > remaining) {
      const fitted = await request.inputPreviews.fit(decisionMessages, model, remaining, {
        freshStart: messages.length,
        freshOnly: true,
      });
      decision = getCompactionDecision(fitted, model.contextWindow, config.reservePercent, model.provider);
      if (!decision.shouldCompact) return false;
    }
  }

  request.logger.info("compaction_triggered", {
    message: `[agent:compaction] triggered source=${decision.source} estimatedTokens=${decision.estimatedTokens} thresholdTokens=${decision.thresholdTokens} reserveTokens=${decision.reserveTokens}`,
    sessionId: request.sessionId,
    fields: {
      source: decision.source,
      estimatedTokens: decision.estimatedTokens,
      thresholdTokens: decision.thresholdTokens,
      reserveTokens: decision.reserveTokens,
      provider: request.config.model.provider,
      model: request.config.model.modelId,
    },
  });

  try {
    return await applyCompaction(messages, request, stream, { preservedMessages });
  } catch (error) {
    if (request.signal?.aborted) throw error;
    // The threshold leaves reserve headroom, so the turn can still run; a real overflow is
    // handled by compactAfterContextOverflow.
    request.proactiveCompactionFailed = true;
    request.logger.warn("compaction_failed", {
      message: `[agent:compaction] proactive compaction failed; continuing without compaction error=${error instanceof Error ? error.message : String(error)}`,
      sessionId: request.sessionId,
      error,
      fields: {
        estimatedTokens: decision.estimatedTokens,
        provider: request.config.model.provider,
        model: request.config.model.modelId,
      },
    });
    return false;
  }
}

async function compactAfterContextOverflow(
  messages: Message[],
  request: LoopRequest,
  stream: AgentStream,
  preserveTailCount: number,
): Promise<boolean> {
  if (!request.config.compaction || request.config.compaction.enabled === false) return false;
  request.logger.warn("compaction_forced", {
    message: "[agent:compaction] forced after context_overflow",
    sessionId: request.sessionId,
    fields: {
      reason: "context_overflow",
      provider: request.config.model.provider,
      model: request.config.model.modelId,
    },
  });
  const splitIndex = Math.max(0, messages.length - preserveTailCount);
  const compactableMessages = messages.slice(0, splitIndex);
  const preservedMessages = messages.slice(splitIndex);
  if (compactableMessages.length === 0 && request.compactionSummary === undefined) return false;
  const compacted = await applyCompaction(compactableMessages, request, stream, {
    bypassMinimum: true,
    preservedMessages,
  });
  if (compacted) {
    messages.splice(0, messages.length, ...compactableMessages);
  }
  return compacted;
}

async function applyCompaction(
  messages: Message[],
  request: LoopRequest,
  stream: AgentStream,
  options?: { bypassMinimum?: boolean; preservedMessages?: Message[] },
): Promise<boolean> {
  const config = request.config.compaction;
  if (!config) return false;
  // The summarizer sees only text for turn-local provider results. Keep the latest
  // unconsumed batch together until the model has actually received its media.
  const { providerToolNames } = request.turnScope;
  let history = messages;
  let preservedMessages = options?.preservedMessages;
  if (providerToolNames.size) {
    const last = messages.findLastIndex((message) => message.role === "assistant");
    const assistant = messages[last];
    if (
      assistant?.role === "assistant" &&
      assistant.content.some((block) => block.type === "tool_call" && providerToolNames.has(block.name))
    ) {
      history = messages.slice(0, last);
      preservedMessages = messages.slice(last);
      if (options?.preservedMessages) preservedMessages.push(...options.preservedMessages);
    }
  }
  const result = await runCompaction({
    messages: history,
    preservedMessages,
    tools: getModelVisibleTools(request.config.model, request.config.tools, messages),
    model: request.config.model,
    systemPrompt: request.config.systemPrompt,
    compactionSummary: request.compactionSummary,
    sessionId: request.sessionId,
    localImageLoader: request.config.localImageLoader,
    inputPreviews: request.inputPreviews,
    compactionConfig: config,
    llmMsgStreamFn: request.streamFunction,
    llmCompactionFn: request.llmCompactionFn,
    stream,
    signal: request.signal,
    bypassMinimum: options?.bypassMinimum,
  });
  if (!result.compacted) {
    // A triggered-but-rejected compaction is invisible in the session file (no entry, no event) —
    // log it so a context stuck above the threshold is diagnosable from runtime logs (QA-10459).
    request.logger.info("compaction_rejected", {
      message: `[agent:compaction] rejected reason=${result.rejectionReason} tokensBefore=${result.tokensBefore}`,
      sessionId: request.sessionId,
      fields: {
        reason: result.rejectionReason,
        tokensBefore: result.tokensBefore,
        provider: request.config.model.provider,
        model: request.config.model.modelId,
      },
    });
    return false;
  }
  messages.splice(0, messages.length, ...result.messages);
  request.compactionSummary = result.compactionSummary;
  return true;
}
