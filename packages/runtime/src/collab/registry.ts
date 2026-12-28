// @summary AgentRegistry — spawn/wait/send_input/close lifecycle for non-blocking multi-agent collab

import type { TextBlock, UserMessage } from "@diligent/core/message-contract";
import {
  getDefaultEffortForClass,
  type ModelClass,
  resolveModel,
  resolveModelForClass,
  supportsThinkingEffort,
} from "@diligent/core/model-registry";
import type { ThinkingEffort } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";
import { createLogger } from "@diligent/logging";
import { PLAN_MODE_DISALLOWED_TOOLS } from "../agent/mode";
import type { ResolvedAgentDefinition } from "../agent/resolved-agent";
import { resolveAgentDefinition } from "../agent/resolved-agent";
import { RuntimeAgent } from "../agent/runtime-agent";
import { createLocalImageLoader, toolOutputStore } from "../infrastructure";
import { withToolInstructions } from "../prompt/tool-instructions";
import { SessionManager } from "../session/manager";
import { isSafeSessionId } from "../session/types";
import { createRuntimeToolHost } from "../tools/capabilities";
import { forkToolForChild } from "../tools/child-fork";
import { CodeModeSession } from "../tools/code-mode/session";
import { assembleModelTools } from "../tools/code-mode/tools";
import { buildDefaultTools } from "../tools/defaults";
import { COLLAB_TOOL_NAMES, TOOL_CAPABILITIES } from "../tools/tool-metadata";
import {
  FORWARDED_PARENT_STEERING_CONTEXT_LABEL,
  findLatestUserMessage,
  forwardableUserBlocks,
  SPAWN_BRIEF_LABEL,
  STEERING_MESSAGE_LABEL,
  withForwardedUserContent,
} from "./context-forwarding";
import { NicknamePool } from "./nicknames";
import { type AgentProgress, AgentProgressTracker, formatAgentProgress } from "./progress";
import type { AgentEntry, AgentStatus, CollabAgentEvent, CollabResumePolicy, CollabToolDeps } from "./types";
import { isFinal } from "./types";

const logger = createLogger({ scope: "runtime.collab" });

type CollabStatusString = "pending" | "running" | "completed" | "errored" | "shutdown";

function statusMessage(s: AgentStatus): string | undefined {
  if (s.kind === "completed") return s.output ?? undefined;
  if (s.kind === "errored") return s.error;
  return undefined;
}

/** Tool names that belong to the collab layer — excluded from child agents. */
export { COLLAB_TOOL_NAMES };

/**
 * Resolves which tools a child agent is allowed to use, given the parent tool set,
 * effective child policy and agent definition policy.
 *
 * Four concerns handled separately:
 * 1. Which non-collab tools survive (intersection of parent tools, agent definition, and restored legacy policy).
 * 2. Whether collab tools should be re-created for the child (signalled by nestedCollabEnabled).
 *    Collab tools are unconditionally excluded from childTools even when nestedCollabEnabled=true because
 *    child agents need *fresh* collab tools bound to their own registry — inheriting parent collab tools
 *    would give them stale references pointing to the parent's registry. buildDefaultTools re-creates them.
 * 3. The allowedChildToolNames set is also used as a post-buildDefaultTools filter (caller's responsibility)
 *    so that freshly-created collab tools survive only when nestedCollabEnabled=true.
 * 4. Surviving inherited tools may opt into a child-boundary fork to freeze provider-owned request state.
 */
export function resolveChildToolAccess(
  parentTools: Tool[],
  params: { allowNestedAgents?: boolean; allowedTools?: string[] },
  agentDefinition: ResolvedAgentDefinition,
): { childTools: Tool[]; nestedCollabEnabled: boolean; allowedChildToolNames: Set<string> } {
  let allowedChildToolNames = new Set(
    parentTools.filter((tool) => !TOOL_CAPABILITIES[tool.name]?.rootOnly).map((tool) => tool.name),
  );
  const agentAllowedTools = agentDefinition.allowedTools?.length ? agentDefinition.allowedTools : undefined;
  const policyAllowedTools = params.allowedTools?.length ? params.allowedTools : undefined;

  if (!params.allowNestedAgents) {
    allowedChildToolNames = new Set([...allowedChildToolNames].filter((toolName) => !COLLAB_TOOL_NAMES.has(toolName)));
  }
  if (agentDefinition.readonly) {
    allowedChildToolNames = new Set(
      [...allowedChildToolNames].filter((toolName) => !PLAN_MODE_DISALLOWED_TOOLS.has(toolName)),
    );
  }
  if (agentAllowedTools) {
    const allowedSet = new Set(agentAllowedTools);
    allowedChildToolNames = new Set([...allowedChildToolNames].filter((toolName) => allowedSet.has(toolName)));
  }
  if (policyAllowedTools) {
    const allowedSet = new Set(policyAllowedTools);
    allowedChildToolNames = new Set([...allowedChildToolNames].filter((toolName) => allowedSet.has(toolName)));
  }

  // Collab tools are always excluded here — child agents receive fresh collab tools from buildDefaultTools
  // when nestedCollabEnabled=true (bound to the child's own registry, not the parent's).
  const childTools = parentTools
    .filter((tool) => !COLLAB_TOOL_NAMES.has(tool.name) && allowedChildToolNames.has(tool.name))
    .map(forkToolForChild);
  const nestedCollabEnabled = [...allowedChildToolNames].some((toolName) => COLLAB_TOOL_NAMES.has(toolName));

  return { childTools, nestedCollabEnabled, allowedChildToolNames };
}

function formatToolList(toolNames: Iterable<string>): string {
  const names = [...toolNames];
  return names.length > 0 ? names.join(", ") : "(none)";
}

function formatMaybeAllowList(toolNames: string[] | undefined): string {
  if (!toolNames || toolNames.length === 0) return "(inherit all)";
  return toolNames.join(", ");
}

function buildZeroToolDiagnostics(
  parentTools: Tool[],
  params: { allowNestedAgents?: boolean; allowedTools?: string[] },
  agentDefinition: ResolvedAgentDefinition,
): string {
  const lines = [
    `Parent tools: [${formatToolList(parentTools.map((tool) => tool.name))}].`,
    `Agent definition: name=${agentDefinition.name}, readonly=${agentDefinition.readonly}, allowedTools=[${formatMaybeAllowList(agentDefinition.allowedTools)}].`,
    `Effective policy: allowNestedAgents=${params.allowNestedAgents === true}, allowedTools=[${formatMaybeAllowList(params.allowedTools)}].`,
  ];
  const agentAllowedTools = agentDefinition.allowedTools?.length ? agentDefinition.allowedTools : undefined;
  const policyAllowedTools = params.allowedTools?.length ? params.allowedTools : undefined;

  let current = new Set(parentTools.map((tool) => tool.name));
  const recordStep = (label: string, next: Set<string>) => {
    const removed = [...current].filter((toolName) => !next.has(toolName));
    lines.push(`${label}: kept [${formatToolList(next)}], removed [${formatToolList(removed)}].`);
    current = next;
  };

  if (!params.allowNestedAgents) {
    recordStep(
      "after nested-collab exclusion",
      new Set([...current].filter((toolName) => !COLLAB_TOOL_NAMES.has(toolName))),
    );
  }
  if (agentDefinition.readonly) {
    recordStep(
      "after readonly/plan disallowed exclusion",
      new Set([...current].filter((toolName) => !PLAN_MODE_DISALLOWED_TOOLS.has(toolName))),
    );
  }
  if (agentAllowedTools) {
    const allowedSet = new Set(agentAllowedTools);
    recordStep(
      "after agent allowedTools allow-list",
      new Set([...current].filter((toolName) => allowedSet.has(toolName))),
    );
  }
  if (policyAllowedTools) {
    const allowedSet = new Set(policyAllowedTools);
    recordStep(
      "after effective policy allowedTools allow-list",
      new Set([...current].filter((toolName) => allowedSet.has(toolName))),
    );
  }

  const finalChildTools = parentTools
    .map((tool) => tool.name)
    .filter((toolName) => !COLLAB_TOOL_NAMES.has(toolName) && current.has(toolName));
  lines.push(`final childTools after collab inheritance exclusion: [${formatToolList(finalChildTools)}].`);
  return lines.join(" ");
}

/** Subset of CollabToolDeps that can safely be mutated between turns (excludes structural fields). */
export type MutableCollabDeps = Omit<CollabToolDeps, "cwd" | "paths" | "maxAgents" | "depth" | "sessionManagerFactory">;

export class AgentRegistry {
  private agents = new Map<string, AgentEntry>();
  private pool = new NicknamePool();
  private maxAgents: number;
  private depth: number;
  private collabEventHandler?: (event: CollabAgentEvent) => void;

  constructor(private deps: CollabToolDeps) {
    this.maxAgents = deps.maxAgents ?? 8;
    this.depth = deps.depth ?? 3;
    this.collabEventHandler = deps.onCollabEvent;
  }

  /**
   * Update the mutable fields of CollabToolDeps in-place.
   * Called at the start of each turn when the registry is reused across turns.
   * Does NOT touch structural fields (cwd, paths, maxAgents, sessionManagerFactory).
   */
  updateDeps(next: MutableCollabDeps): void {
    this.deps = {
      ...this.deps,
      model: next.model,
      effort: next.effort,
      fastMode: next.fastMode,
      agentDefinitions: next.agentDefinitions,
      parentTools: next.parentTools,
      parentSystemPrompt: next.parentSystemPrompt,
      mode: next.mode,
      getParentSessionId: next.getParentSessionId,
      getParentUserMessage: next.getParentUserMessage,
      approve: next.approve,
      ask: next.ask,
      streamFn: next.streamFn,
      onCollabEvent: next.onCollabEvent,
      onChildStop: next.onChildStop,
      onChildEntryAppended: next.onChildEntryAppended,
      getUserId: next.getUserId,
      userId: next.userId,
      runObserved: next.runObserved,
      observeModelAttempt: next.observeModelAttempt,
      agentLoopHookFactories: next.agentLoopHookFactories,
      codeMode: next.codeMode,
      toolSearchPolicy: next.toolSearchPolicy,
    };
    // Sync the collab event handler if it was updated
    if (next.onCollabEvent !== undefined) {
      this.collabEventHandler = next.onCollabEvent;
    }
  }

  /** Set or replace the collab event handler. Used by SessionManager to wire events into the active stream. */
  setCollabEventHandler(handler: ((event: CollabAgentEvent) => void) | undefined): void {
    this.collabEventHandler = handler;
  }

  private emit(event: CollabAgentEvent): void {
    this.collabEventHandler?.(event);
  }

  private unknownAgentError(message: string): Error {
    const known = this.getKnownAgents()
      .slice(-20)
      .map(({ threadId, nickname, status }) => ({
        threadId,
        nickname,
        status: status.kind,
      }));
    return new Error(
      `${message}. Recent known agents in this session: ${JSON.stringify(known)}. ` +
        "Copy an exact threadId from the original spawn result or this list and retry. An unknown ID does not mean the original agent was lost.",
    );
  }

  /**
   * Spawn a new sub-agent in the background.
   * Synchronous — returns immediately with {threadId, nickname}.
   */
  spawn(params: {
    prompt: string;
    description: string;
    agentType?: string;
    resumeId?: string;
    allowNestedAgents?: boolean;
    modelClass?: ModelClass;
  }): {
    threadId: string;
    nickname: string;
  } {
    if (this.depth <= 0) {
      throw new Error("Max agent nesting depth reached. Cannot spawn further child agents.");
    }

    const resumeId = params.resumeId || undefined;

    const activeCount = [...this.agents.values()].filter((e) => !isFinal(e.status)).length;
    if (activeCount >= this.maxAgents) {
      throw new Error(`Max active agents reached (${this.maxAgents}). Close some agents first.`);
    }

    if (resumeId && !isSafeSessionId(resumeId)) {
      throw new Error(`Invalid resume target: ${resumeId}`);
    }
    const restoredEntry = resumeId ? this.agents.get(resumeId) : undefined;
    if (resumeId && !restoredEntry) {
      throw this.unknownAgentError(`Unknown resume target: ${resumeId}`);
    }
    if (restoredEntry && !isFinal(restoredEntry.status)) {
      throw new Error(`Cannot resume active agent: ${resumeId}`);
    }
    const restoredPolicy = restoredEntry?.resumePolicy;
    if (restoredPolicy) assertCompatibleResumePolicy(params, restoredPolicy);
    const agentType = restoredPolicy?.agentType ?? params.agentType ?? "general";
    const agentDefinition = resolveAgentDefinition(this.deps.agentDefinitions, agentType);
    if (!agentDefinition) {
      throw new Error(`Unknown or unavailable agent type: ${agentType}`);
    }
    const nickname = restoredEntry?.nickname ?? this.pool.reserve();
    const abortController = new AbortController();
    const goalScope = this.deps.getGoalScope?.();
    const goalExecutionId = crypto.randomUUID();
    goalScope?.signal.throwIfAborted();

    const parentModel = resolveModel(this.deps.model);
    // Model selection is not the parent's to make. An agent uses its AGENT.md `model_class` when it declares
    // one; otherwise it inherits the parent's model and effort. A spawn-time `params.modelClass` is ignored on
    // purpose — only a resume keeps its original class.
    const targetClass = restoredPolicy ? restoredPolicy.modelClass : agentDefinition.defaultModelClass;
    const effectiveAllowedTools = normalizeToolAllowlist(restoredPolicy?.allowedTools);
    const effectivePolicy: CollabResumePolicy = {
      agentType,
      ...(targetClass !== undefined && { modelClass: targetClass }),
      ...(effectiveAllowedTools ? { allowedTools: effectiveAllowedTools } : {}),
      allowNestedAgents: restoredPolicy?.allowNestedAgents ?? params.allowNestedAgents === true,
    };
    const accessParams = {
      allowNestedAgents: effectivePolicy.allowNestedAgents,
      allowedTools: effectivePolicy.allowedTools,
    };

    // Build child tool list
    const { childTools, nestedCollabEnabled, allowedChildToolNames } = resolveChildToolAccess(
      this.deps.parentTools,
      accessParams,
      agentDefinition,
    );

    if (childTools.length === 0 && !nestedCollabEnabled) {
      logger.warn("agent_spawned_without_tools", {
        message:
          `[collab] Spawning agent '${agentType}' with zero tools after filtering. ` +
          buildZeroToolDiagnostics(this.deps.parentTools, accessParams, agentDefinition),
        sessionId: this.deps.getParentSessionId?.(),
        fields: { agentType },
      });
    }

    let nestedAgentPolicy =
      "Nested sub-agent delegation is disabled for this run. Do not call spawn_agent, wait, send_input, or close_agent, and do not attempt to coordinate additional sub-agents.";
    if (effectivePolicy.allowNestedAgents) {
      nestedAgentPolicy =
        "Nested sub-agent tools were explicitly enabled for this run. Use them only if the parent instruction clearly requires further delegation; otherwise do the work yourself.";
    }
    let agentRoleSections: { label: string; content: string }[];
    if (agentDefinition.systemPromptPrefix) {
      agentRoleSections = [{ label: "agent_role", content: agentDefinition.systemPromptPrefix }];
    } else {
      agentRoleSections = [];
    }
    let modeSections: { label: string; content: string }[];
    if (this.deps.mode === "plan") {
      modeSections = [
        {
          label: "mode",
          content:
            "The parent is in Plan Mode. Remain read-only, including when using external tools. Do not implement changes or mutate files, services, or user data. Return findings for the parent's plan.",
        },
      ];
    } else if (this.deps.mode === "execute") {
      modeSections = [
        {
          label: "mode",
          content:
            "The parent is in Execute Mode. Work autonomously on the assigned scope. Make routine implementation choices, but do not guess essential targets or authority. If required information is missing, finish independent work and report the blocker to the parent.",
        },
      ];
    } else {
      modeSections = [];
    }
    const childSystemPrompt = [
      ...(this.deps.parentSystemPrompt ?? []).filter((section) =>
        ["base", "instructions", "additional", "memory", "skills", "skill_usage_guardrail"].includes(section.label),
      ),
      ...agentRoleSections,
      {
        label: "runtime_context",
        content: `Current working directory: ${this.deps.cwd}`,
      },
      {
        label: "nested_subagent_policy",
        content: nestedAgentPolicy,
      },
      ...modeSections,
    ];

    // Only an explicit class selects another model; classless children inherit the parent directly.
    const childModel = targetClass === undefined ? parentModel : resolveModelForClass(parentModel, targetClass);
    const childEffort = resolveChildEffort(this.deps.effort, targetClass, childModel);

    const factory = this.deps.sessionManagerFactory ?? ((cfg) => new SessionManager(cfg));

    // Wire onChildStop as onStop for the child manager.
    // The `let childManager` binding is valid because onStop is only called
    // after the manager has been fully constructed and run() settles.
    const onChildStop = this.deps.onChildStop;
    const onEntryAppended = this.deps.onChildEntryAppended;
    const userId = this.deps.getUserId ? this.deps.getUserId() : this.deps.userId;
    const shellProcesses = this.deps.shellProcesses;
    let childManager: SessionManager;
    // The child agent is rebuilt per turn; one session keeps its yielded exec cells and store across turns.
    const childCodeModeSession = new CodeModeSession({ cwd: this.deps.cwd });

    const childManagerConfig: Parameters<typeof factory>[0] = {
      cwd: this.deps.cwd,
      paths: this.deps.paths,
      getUserId: () => userId,
      onEntryAppended,
      runObserved: this.deps.runObserved,
      onStop:
        onChildStop &&
        ((context) =>
          onChildStop({
            sessionId: childManager.sessionId,
            sessionPath: childManager.sessionPath ?? "",
            cwd: this.deps.cwd,
            model: childModel,
            provider: childModel.provider,
            effort: childEffort,
            userId,
            context,
          })),
      agent: async (): Promise<RuntimeAgent> => {
        const childAsk =
          this.deps.ask &&
          ((
            request: import("../tools/user-input-types").UserInputRequest,
            options?: import("../tools/capabilities").RuntimeRequestOptions,
          ) =>
            this.deps.ask!(
              {
                ...request,
                source: { threadId: childManager.sessionId, nickname },
              },
              { signal: options?.signal ?? abortController.signal },
            ));

        const childDeps = {
          ...this.deps,
          parentSystemPrompt: childSystemPrompt,
          userId,
          getUserId: () => userId,
          onChildEntryAppended: onEntryAppended,
          getParentSessionId: () => childManager.sessionId,
          getParentUserMessage: () => findLatestUserMessage(childManager.getContext()),
          getGoalScope: () => goalScope,
          parentTools: childTools,
          ask: childAsk,
          depth: this.depth - 1,
        };
        const result = await buildDefaultTools({
          cwd: this.deps.cwd,
          paths: this.deps.paths,
          collabDeps: nestedCollabEnabled ? childDeps : undefined,
          parentToolOverride: childTools,
          enableCollabTools: nestedCollabEnabled,
          host: createRuntimeToolHost(this.deps.approve, childAsk),
        });

        const filteredTools = result.tools.filter((tool) => allowedChildToolNames.has(tool.name));
        const exposedTools = assembleModelTools(
          filteredTools,
          {
            codeMode: this.deps.codeMode ?? "on",
            session: childCodeModeSession,
            outputStore: this.deps.toolOutputStore ?? toolOutputStore,
          },
          childModel.provider,
          this.deps.toolSearchPolicy,
        );
        const loopHooks =
          this.deps.agentLoopHookFactories?.flatMap((createHooks) =>
            createHooks({
              cwd: this.deps.cwd,
              agentKind: "child",
              model: childModel,
              tools: exposedTools,
              parentSessionId: this.deps.getParentSessionId?.(),
              sessionId: childManager.sessionId,
              logger: logger.child({ scope: "runtime.collab.agent-loop-hooks" }),
            }),
          ) ?? [];

        return new RuntimeAgent(
          childModel,
          withToolInstructions(childSystemPrompt, filteredTools),
          exposedTools,
          {
            effort: childEffort,
            fastMode: this.deps.fastMode,
            llmMsgStreamFn: this.deps.streamFn,
            observeModelAttempt: this.deps.observeModelAttempt,
            localImageLoader: createLocalImageLoader(this.deps.cwd),
            toolOutputStore: this.deps.toolOutputStore ?? toolOutputStore,
            loopHooks,
          },
          result.registry,
          childCodeModeSession,
        );
      },
      parentSession: this.deps.getParentSessionId?.(),
      collabMeta: {
        nickname,
        description: params.description || undefined,
      },
      sessionId: resumeId,
    };

    childManager = factory(childManagerConfig);

    // Use child sessionId as the canonical threadId
    const threadId = resumeId ?? childManager.sessionId;
    const callId = threadId;

    this.emit({
      type: "collab_spawn_begin",
      callId,
      prompt: params.prompt,
      agentType,
    });

    const entry: AgentEntry = {
      threadId,
      nickname,
      agentType,
      description: params.description,
      sessionManager: childManager,
      promise: Promise.resolve({ kind: "pending" as const }), // replaced below
      status: { kind: "pending" },
      abortController,
      createdAt: Date.now(),
      progress: new AgentProgressTracker(),
      resumePolicy: effectivePolicy,
    };

    // Background promise — always resolves, never rejects
    const emitSpawnEnd = (status: CollabStatusString, message?: string): void => {
      this.emit({
        type: "collab_spawn_end",
        callId,
        childThreadId: threadId,
        nickname,
        agentType,
        description: params.description || undefined,
        prompt: params.prompt,
        status,
        message,
      });
    };

    const promise = (async (): Promise<AgentStatus> => {
      entry.status = { kind: "running" };

      // Create or resume session
      if (resumeId) {
        const resumed = await childManager.resume({ sessionId: resumeId });
        if (!resumed) {
          throw new Error(`Unable to resume agent session: ${resumeId}`);
        }
      } else {
        await childManager.create();
      }

      const forwarded = withForwardedUserContent(this.deps.getParentUserMessage?.(), params.prompt, SPAWN_BRIEF_LABEL);
      if (forwarded.forwardedTimestamp !== undefined) {
        entry.lastForwardedParentMessageTimestamp = forwarded.forwardedTimestamp;
      }
      const userMessage: UserMessage = {
        role: "user",
        content: forwarded.content,
        timestamp: Date.now(),
      };

      let output: string | null = null;
      let turnNumber = 0;
      let fatalError: string | null = null;
      let coreTurnId = "";

      const unsub = childManager.subscribe((event) => {
        entry.progress.record(event);
        if (event.type === "turn_start") {
          coreTurnId = event.turnId;
          turnNumber++;
          this.emit({
            type: "turn_start",
            turnId: event.turnId,
            childThreadId: threadId,
            nickname,
            turnNumber,
          });
        } else if (event.type === "usage") {
          goalScope?.recordUsage({ sessionId: threadId, executionId: goalExecutionId, coreTurnId, ...event.usage });
        } else if (event.type === "message_start") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "message_discarded") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "message_delta") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "tool_start") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "tool_update") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "tool_end") {
          this.emit({ ...event, childThreadId: threadId, nickname });
        } else if (event.type === "message_end") {
          this.emit({ ...event, childThreadId: threadId, nickname });
          const textBlocks = event.message.content.filter((b): b is TextBlock => b.type === "text");
          output = textBlocks.map((b) => b.text).join("\n") || null;
        } else if (event.type === "error" && event.fatal) {
          fatalError = event.error.message;
        }
      });

      try {
        await childManager.run(userMessage, { signal: abortController.signal });
      } catch (err) {
        fatalError = err instanceof Error ? err.message : String(err);
      } finally {
        unsub();
        await shellProcesses?.dispose(threadId);
      }

      if (fatalError !== null) {
        await childManager.waitForWrites();
        const status: AgentStatus = { kind: "errored", error: fatalError };
        entry.status = status;
        emitSpawnEnd("errored", fatalError);
        return status;
      }

      await childManager.waitForWrites();
      const status: AgentStatus = { kind: "completed", output };
      entry.status = status;
      emitSpawnEnd("completed", statusMessage(status));
      return status;
    })().catch((err: unknown): AgentStatus => {
      const message = err instanceof Error ? err.message : String(err);
      const status: AgentStatus = { kind: "errored", error: message };
      entry.status = status;
      emitSpawnEnd("errored", message);
      return status;
    });

    // biome-ignore lint/plugin/no-tiny-function: listener identity: added and removed by reference
    const cancelGoal = () => abortController.abort();
    goalScope?.childStarted(threadId);
    goalScope?.signal.addEventListener("abort", cancelGoal, { once: true });
    if (goalScope?.signal.aborted) cancelGoal();
    entry.promise = promise.finally(() => {
      goalScope?.signal.removeEventListener("abort", cancelGoal);
      goalScope?.childFinished(threadId);
    });
    this.agents.set(threadId, entry);

    emitSpawnEnd("running");

    return { threadId, nickname };
  }

  /**
   * Wait for one or more agents to reach a final state.
   * Returns once all requested ids are final (or timeout/abort fires).
   * onUpdate is called with a status summary string on each change.
   */
  async wait(
    ids: string[],
    timeoutMs: number,
    onUpdate?: (s: string) => void,
    signal?: AbortSignal,
  ): Promise<{ status: Record<string, AgentStatus>; timedOut: boolean }> {
    const unknownIds = ids.filter((id) => !this.agents.has(id));
    if (unknownIds.length > 0) {
      throw this.unknownAgentError(`Unknown agent IDs: ${unknownIds.join(", ")}`);
    }

    const waitCallId = `wait-${Date.now()}`;
    this.emit({
      type: "collab_wait_begin",
      callId: waitCallId,
      agents: ids.map((id) => {
        const entry = this.agents.get(id)!;
        return { threadId: id, nickname: entry.nickname, description: entry.description || undefined };
      }),
    });

    const pending: AgentEntry[] = [];

    for (const id of ids) {
      const entry = this.agents.get(id)!;
      if (!isFinal(entry.status)) pending.push(entry);
    }

    // biome-ignore lint/plugin/no-tiny-function: both result paths must snapshot statuses identically
    const snapshotStatuses = (): Record<string, AgentStatus> =>
      Object.fromEntries(ids.map((id) => [id, this.agents.get(id)!.status]));

    const emitWaitEnd = (statuses: Record<string, AgentStatus>, timedOut: boolean): void => {
      this.emit({
        type: "collab_wait_end",
        callId: waitCallId,
        agentStatuses: ids.map((id) => {
          const entry = this.agents.get(id)!;
          const status = statuses[id] ?? entry.status;
          const progress = status.kind === "running" ? entry.progress.snapshot() : undefined;
          return {
            threadId: id,
            nickname: entry.nickname,
            status: status.kind,
            // A running agent reports its progress digest instead of a final message.
            message: statusMessage(status) ?? (progress ? formatAgentProgress(progress) : undefined),
          };
        }),
        timedOut,
      });
    };

    if (pending.length === 0) {
      const result = snapshotStatuses();
      emitWaitEnd(result, false);
      return { status: result, timedOut: false };
    }

    // Wait for the first batch of pending to finish or timeout
    const statusSummary = () => {
      const parts = ids.map((id) => {
        const e = this.agents.get(id)!;
        const done = isFinal(e.status);
        return `${e.nickname} ${done ? "✓" : e.status.kind}`;
      });
      return parts.join(" | ");
    };

    let timedOut = false;
    let terminal = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;

    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(() => {
        if (!terminal) {
          timedOut = true;
          resolve();
        }
      }, timeoutMs);
    });

    const racers = pending.map((entry) =>
      entry.promise.then(() => {
        if (!terminal) onUpdate?.(statusSummary());
      }),
    );

    let abortPromise: Promise<void>;
    if (signal) {
      abortPromise = new Promise<void>((resolve) => {
        if (signal.aborted) {
          timedOut = true;
          resolve();
          return;
        }
        abortHandler = () => {
          if (!terminal) {
            timedOut = true;
            resolve();
          }
        };
        signal.addEventListener("abort", abortHandler, { once: true });
      });
    } else {
      abortPromise = new Promise<void>(() => {});
    } // never resolves

    try {
      await Promise.race([Promise.all(racers), timeoutPromise, abortPromise]);
    } finally {
      terminal = true;
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
    }

    // Snapshot once in requested-id order. The returned object is never mutated by late child completion.
    const result = snapshotStatuses();

    emitWaitEnd(result, timedOut);

    return { status: result, timedOut };
  }

  /**
   * Send a steering message to a running agent. With `interrupt`, the child's running tool batch is aborted
   * (or its next batch skipped while the model streams) so the message reaches the model on its next turn.
   */
  async sendInput(threadId: string, message: string, options?: { interrupt?: boolean }): Promise<void> {
    const entry = this.agents.get(threadId);
    if (!entry) throw this.unknownAgentError(`Unknown agent: ${threadId}`);
    if (isFinal(entry.status)) {
      throw new Error(
        `Agent ${entry.nickname} is not running (${entry.status.kind}). ` +
          `To continue it with this message, call spawn_agent with resume_id "${threadId}" and the message.`,
      );
    }

    const callId = `interaction-${threadId}-${Date.now()}`;
    this.emit({
      type: "collab_interaction_begin",
      callId,
      receiverThreadId: threadId,
      receiverNickname: entry.nickname,
      prompt: message,
    });

    const parentUserMessage = this.deps.getParentUserMessage?.();
    const isNewParentMessage =
      parentUserMessage !== undefined &&
      (entry.lastForwardedParentMessageTimestamp === undefined ||
        parentUserMessage.timestamp > entry.lastForwardedParentMessageTimestamp);
    const parentBlocks = isNewParentMessage ? forwardableUserBlocks(parentUserMessage) : [];
    if (parentUserMessage && parentBlocks.length > 0) {
      entry.lastForwardedParentMessageTimestamp = parentUserMessage.timestamp;
      entry.sessionManager.steer({
        role: "user",
        content: [
          { type: "text", text: FORWARDED_PARENT_STEERING_CONTEXT_LABEL },
          ...parentBlocks,
          { type: "text", text: STEERING_MESSAGE_LABEL },
          { type: "text", text: message },
        ],
        timestamp: Date.now(),
      });
    } else {
      entry.sessionManager.steer(message);
    }
    if (options?.interrupt) entry.sessionManager.interruptTools();

    this.emit({
      type: "collab_interaction_end",
      callId,
      receiverThreadId: threadId,
      receiverNickname: entry.nickname,
      prompt: message,
      status: entry.status.kind,
    });
  }

  /** Abort an agent and wait for it to settle. Returns final status. */
  async close(threadId: string): Promise<AgentStatus> {
    const entry = this.agents.get(threadId);
    if (!entry) throw this.unknownAgentError(`Unknown agent: ${threadId}`);

    const closeCallId = `close-${threadId}`;
    this.emit({
      type: "collab_close_begin",
      callId: closeCallId,
      childThreadId: threadId,
      nickname: entry.nickname,
    });

    if (!isFinal(entry.status)) {
      entry.abortController.abort();
    }

    const finalStatus = await entry.promise;
    entry.status = { kind: "shutdown" };

    this.emit({
      type: "collab_close_end",
      callId: closeCallId,
      childThreadId: threadId,
      nickname: entry.nickname,
      status: finalStatus.kind,
      message: statusMessage(finalStatus),
    });

    return finalStatus;
  }

  getStatus(threadId: string): AgentStatus {
    const entry = this.agents.get(threadId);
    if (!entry) throw this.unknownAgentError(`Unknown agent: ${threadId}`);
    return entry.status;
  }

  /** Progress digest of a running agent; undefined for unknown or finished agents. */
  getProgress(threadId: string): AgentProgress | undefined {
    const entry = this.agents.get(threadId);
    return entry && entry.status.kind === "running" ? entry.progress.snapshot() : undefined;
  }

  getNickname(threadId: string): string | undefined {
    return this.agents.get(threadId)?.nickname;
  }

  getKnownAgents(): Array<{ threadId: string; nickname: string; description: string; status: AgentStatus }> {
    return [...this.agents.values()].map((entry) => ({
      threadId: entry.threadId,
      nickname: entry.nickname,
      description: entry.description,
      status: entry.status,
    }));
  }

  /**
   * Restore a previously-known agent as shutdown.
   * Used on session resume to re-populate the in-memory registry
   * so that thread IDs from a prior server lifetime remain valid.
   */
  restoreAgent(threadId: string, nickname: string, policy?: CollabResumePolicy): void {
    if (this.agents.has(threadId)) return; // already known
    const normalizedPolicyAllowedTools = normalizeToolAllowlist(policy?.allowedTools);
    let resumePolicy:
      | { allowedTools?: string[]; agentType: string; modelClass?: ModelClass; allowNestedAgents: boolean }
      | undefined;
    if (policy) {
      resumePolicy = {
        ...policy,
        ...(normalizedPolicyAllowedTools ? { allowedTools: normalizedPolicyAllowedTools } : {}),
      };
    }
    this.agents.set(threadId, {
      threadId,
      nickname,
      agentType: "unknown",
      description: "",
      sessionManager: null as unknown as import("../session/manager").SessionManager,
      promise: Promise.resolve({ kind: "shutdown" as const }),
      status: { kind: "shutdown" },
      abortController: new AbortController(),
      createdAt: 0,
      progress: new AgentProgressTracker(),
      ...(resumePolicy && { resumePolicy }),
    });
  }

  /** Abort all agents and wait for them all to settle. */
  async shutdownAll(): Promise<void> {
    const entries = [...this.agents.values()];
    for (const entry of entries) {
      if (!isFinal(entry.status)) {
        entry.abortController.abort();
      }
    }
    await Promise.allSettled(entries.map((e) => e.promise));
    this.agents.clear();
  }
}

function assertCompatibleResumePolicy(
  params: {
    agentType?: string;
    allowNestedAgents?: boolean;
    modelClass?: ModelClass;
  },
  policy: CollabResumePolicy,
): void {
  if (
    (params.agentType !== undefined && params.agentType !== policy.agentType) ||
    (params.modelClass !== undefined && params.modelClass !== policy.modelClass) ||
    (params.allowNestedAgents !== undefined && params.allowNestedAgents !== policy.allowNestedAgents)
  ) {
    throw new Error("Cannot resume child with policy different from its immutable policy.");
  }
}

function normalizeToolAllowlist(tools: string[] | undefined): string[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  const normalized = [...new Set(tools)].sort();
  return normalized.length > 0 ? normalized : undefined;
}

function resolveChildEffort(
  parentEffort: ThinkingEffort,
  modelClass: ModelClass | undefined,
  childModel: ReturnType<typeof resolveModelForClass>,
): ThinkingEffort {
  if (modelClass === undefined) return parentEffort;
  const defaultEffort = getDefaultEffortForClass(modelClass);
  if (supportsThinkingEffort(childModel, defaultEffort)) {
    return defaultEffort;
  }
  if (!childModel.supportsThinking) {
    return parentEffort;
  }
  if (supportsThinkingEffort(childModel, parentEffort)) {
    return parentEffort;
  }
  return childModel.supportedEfforts?.[0] ?? "medium";
}
