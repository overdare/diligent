// @summary AgentStatus, AgentEntry, CollabToolDeps, and CollabEvent types for non-blocking multi-agent collab

import type { Message, UserMessage } from "@diligent/core/message-contract";
import type { ModelClass } from "@diligent/core/model-registry";
import type { ModelRef, SystemSection, ThinkingEffort } from "@diligent/core/provider-contract";
import type { Tool, ToolOutputFileStore } from "@diligent/core/tool-contract";
import type { Mode } from "../agent/mode";
import type { ResolvedAgentDefinition } from "../agent/resolved-agent";
import type { AgentEvent, ChildAgentEvent } from "../agent-event";
import type { DiligentPaths } from "../infrastructure";
import type { SessionManager } from "../session/manager";
import type { AgentLoopHookFactory } from "../tools/bundled-provider";
import type { ApprovalHandler } from "../tools/capabilities";
import type { CodeMode } from "../tools/code-mode/tools";
import type { ShellProcessRegistry } from "../tools/shell-processes";
import type { ToolSearchPolicy } from "../tools/tool-search";
import type { UserInputRequest, UserInputResponse } from "../tools/user-input-types";
import type { AgentProgressTracker } from "./progress";

export interface ChildStopInfo {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  model: ModelRef;
  provider?: string;
  effort: ThinkingEffort;
  userId?: string;
  context: Message[];
}

export type AgentStatus =
  | { kind: "pending" }
  | { kind: "running" }
  | { kind: "completed"; output: string | null }
  | { kind: "errored"; error: string }
  | { kind: "shutdown" };

export function isFinal(s: AgentStatus): boolean {
  return s.kind !== "pending" && s.kind !== "running";
}

export interface AgentEntry {
  threadId: string;
  nickname: string;
  agentType: string;
  description: string;
  sessionManager: SessionManager;
  promise: Promise<AgentStatus>; // always resolves, never rejects
  status: AgentStatus;
  abortController: AbortController;
  createdAt: number;
  /** Live turn/tool/message progress, reported by `wait` while the agent runs. */
  progress: AgentProgressTracker;
  resumePolicy?: CollabResumePolicy;
  /** Timestamp of the last parent user message forwarded to this child, used to avoid resending on steer. */
  lastForwardedParentMessageTimestamp?: number;
}

/** Security-relevant child policy that must not broaden when a persisted child is resumed. */
export interface CollabResumePolicy {
  agentType: string;
  modelClass?: ModelClass;
  allowedTools?: string[];
  allowNestedAgents: boolean;
}

/** Events emitted by the collab layer — collab boundary events + child tool/turn events with childThreadId. */
export type CollabAgentEvent = Extract<AgentEvent, { type: `collab_${string}` }> | ChildAgentEvent;

export interface CollabToolDeps {
  getGoalScope?: () => import("../goals/controller").GoalWorkScope | undefined;
  cwd: string;
  paths: DiligentPaths;
  model: ModelRef;
  effort: ThinkingEffort;
  fastMode?: boolean;
  agentDefinitions: ResolvedAgentDefinition[];
  parentTools: Tool[];
  parentSystemPrompt?: SystemSection[];
  mode?: Mode;
  maxAgents?: number; // default 8
  /**
   * Maximum nesting depth for child agents. Decremented on each spawn.
   * Spawn is refused when depth reaches 0. Default: 3.
   */
  depth?: number;
  getParentSessionId?: () => string | undefined;
  /** Latest user message from the parent session, forwarded into child opening and steering messages. */
  getParentUserMessage?: () => UserMessage | undefined;
  sessionManagerFactory?: (config: import("../session/manager").SessionManagerConfig) => SessionManager;
  /** Called when collab boundary events fire (spawn/wait/close begin+end). */
  onCollabEvent?: (event: CollabAgentEvent) => void;
  /** Routes sub-agent user input requests up to the parent session's ask handler. */
  ask?: (
    request: UserInputRequest,
    options?: import("../tools/capabilities").RuntimeRequestOptions,
  ) => Promise<UserInputResponse>;
  /** Routes sub-agent approval requests up to the parent session's approval handler. */
  approve?: ApprovalHandler;
  /** Stream function for child agents — when omitted, falls back to the global stream resolver. */
  streamFn?: import("@diligent/core/provider-contract").StreamFunction;
  /** Parent-selected full-output store, retained by every nested collaboration registry. */
  toolOutputStore?: ToolOutputFileStore;
  shellProcesses?: ShellProcessRegistry;
  /** Authenticated user captured for a child execution's persistence and lifecycle. */
  userId?: string;
  /** Resolve the owner at spawn/resume; active children retain the captured identity. */
  getUserId?: () => string | undefined;
  /** Host observer for durable child entries, inherited by nested children. */
  onChildEntryAppended?: import("../session/manager").SessionManagerConfig["onEntryAppended"];
  /** Optional product-owned observation scope for child executions. */
  observeModelAttempt?: import("@diligent/core/agent").AgentOptions["observeModelAttempt"];
  runObserved?: import("../session/types").SessionManagerConfig["runObserved"];
  /** Runs the same external Stop lifecycle used for parent turns. */
  onChildStop?: (info: ChildStopInfo) => Promise<void>;
  /** Product hook factories are retained through nesting; each child receives fresh hook instances. */
  agentLoopHookFactories?: readonly AgentLoopHookFactory[];
  /** `tools.codeMode` applied to each child agent's tool list (each child gets its own cells and store). */
  codeMode?: CodeMode;
  toolSearchPolicy?: ToolSearchPolicy;
}
