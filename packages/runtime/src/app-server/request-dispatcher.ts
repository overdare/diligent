// @summary Client request dispatch context, session defaults injection, and request router for DiligentAppServer

import { normalizeThinkingEffort, resolveModel, sameModelRef } from "@diligent/core/model-registry";
import type {
  ModelRef,
  NativeCompactFn,
  ProviderManager,
  ProviderName,
  StreamFunction,
} from "@diligent/core/provider-contract";
import type { AuthStoreOptions } from "../auth/auth-store";
import type { ProviderAuthPresenter } from "../auth/provider-auth-presenter";
import type { DiligentConfig } from "../config/schema";
import { sessionOutputStore } from "../infrastructure/session-results";
import type { ModelInfo } from "../protocol/index";
import {
  DILIGENT_CLIENT_REQUEST_METHODS,
  type DiligentClientRequest,
  type DiligentServerNotification,
  type Mode,
  type ThinkingEffort,
} from "../protocol/index";
import type { RpcPeer } from "../rpc/channel";
import {
  buildProviderList,
  type ConfigReloadResult,
  handleAuthOAuthCancel,
  handleAuthOAuthStart,
  handleAuthRemove,
  handleAuthSet,
  handleConfigReload,
  handleConfigSet,
  handleImageUpload,
} from "./config-handlers";
import { type ExperimentConfigManager, handleExperimentsList, handleExperimentsSet } from "./experiment-handlers";
import { readFilePreview, resolveFilePreviewCwd } from "./file-handlers";
import { handleMcpList, handleMcpLoginStart, handleMcpLogout } from "./mcp-handlers";
import { handleMemoryList, handleMemoryUpdate } from "./memory-handlers";
import { handleThreadDelete, handleThreadHistory, handleThreadList, handleThreadResume } from "./session-handlers";
import { handleSkillsList, handleSkillsSet, type SkillConfigManager } from "./skill-handlers";
import { handleSubagentsList, handleSubagentsSet, type SubagentConfigManager } from "./subagent-handlers";
import {
  handleEffortSet,
  handleFastModeSet,
  handleModeSet,
  handleThreadCompactStart,
  handleThreadRead,
  handleThreadStart,
  type ThreadHandlersContext,
  type ThreadRuntime,
} from "./thread-handlers";
import { handleToolsList, handleToolsSet } from "./tool-handlers";
import {
  handleTurnInterrupt,
  handleTurnStart,
  handleTurnSteer,
  handleTurnSteerCancel,
  handleTurnSteerUpdate,
} from "./turn-handlers";

// ─── Connected peer ──────────────────────────────────────────────────────────

/** Represents a connected client with its per-connection state. */
export interface ConnectedPeer {
  id: string;
  peer: RpcPeer;
  subscriptions: Set<string>;
  currentThreadId: string | null;
  threadSelection?: number;
  interactiveTerminal?: boolean;
  cwd: string;
  mode: Mode;
  effort: ThinkingEffort;
  userId?: string;
}

// ─── Dispatch context ────────────────────────────────────────────────────────

export interface ModelConfig {
  currentModel: ModelRef | undefined;
  getAvailableModels: () => ModelInfo[];
  onModelChange: (model: ModelRef, threadId?: string) => void;
}

export interface ToolConfigManager {
  getTools: () => DiligentConfig["tools"] | undefined;
  setTools: (tools: DiligentConfig["tools"] | undefined) => void;
}

/**
 * All dependencies that dispatchClientRequest() needs to route a request.
 * Built by DiligentAppServer.buildRequestDispatchContext() and passed to the
 * free function so the routing logic can live in a separate module.
 */
export interface ClientRequestDispatchContext {
  // Server identity
  serverName: string;
  serverVersion: string;
  getInitializeResult: (() => Record<string, unknown> | Promise<Record<string, unknown> | undefined>) | undefined;

  // Connection access
  getConnection(id: string): ConnectedPeer | undefined;
  terminalAvailable: boolean;
  setConnectionCurrentThreadId(connectionId: string, threadId: string | null): void;

  // Thread operations
  threadHandlersCtx: ThreadHandlersContext;
  turnInitiators: Map<string, string>;
  toolConfig: ToolConfigManager | undefined;
  skillConfig: SkillConfigManager | undefined;
  experimentConfig: ExperimentConfigManager | undefined;
  subagentConfig: SubagentConfigManager | undefined;
  reloadConfig: (() => Promise<ConfigReloadResult>) | undefined;

  // Subscription management
  subscribeToThread(connectionId: string, threadId: string): string;
  unsubscribeFromThread(subscriptionId: string): boolean;

  // Runtime resolver
  resolveThreadRuntime(threadId: string): Promise<ThreadRuntime>;

  // Model/config state
  modelConfig: ModelConfig | undefined;
  currentModel: ModelRef | undefined;
  setCurrentModel(model: ModelRef | undefined): void;
  streamFunction: StreamFunction | undefined;
  createNativeCompaction: ((provider: ProviderName) => NativeCompactFn | undefined) | undefined;
  lastUsedModelByCwd: Map<string, ModelRef>;
  lastUsedEffortByCwd: Map<string, ThinkingEffort>;

  // Auth state
  providerManager: ProviderManager | undefined;
  providerAuthPresenter: ProviderAuthPresenter | undefined;
  authStore: AuthStoreOptions | undefined;
  oauthPending: Promise<void> | null;
  setOAuthPending(value: Promise<void> | null): void;
  oauthAbortController: AbortController | null;
  setOAuthAbortController(controller: AbortController | null): void;
  openBrowser: ((url: string) => void) | undefined;

  // Notification emitter and other config
  emit(notification: DiligentServerNotification): Promise<void>;
  toImageUrl: ((path: string) => string | undefined) | undefined;
  cwd: string | undefined;
}

// ─── Session defaults injection ──────────────────────────────────────────────

/**
 * Inject connection-scoped defaults (cwd, mode, effort, threadId) into raw
 * request params before they are validated against the schema.
 */
export function applySessionDefaults(
  connectionId: string,
  method: string,
  params: Record<string, unknown>,
  getConnection: (id: string) => ConnectedPeer | undefined,
): Record<string, unknown> {
  const conn = getConnection(connectionId);
  if (!conn) return params;

  if (method === DILIGENT_CLIENT_REQUEST_METHODS.THREAD_START) {
    return {
      ...params,
      cwd: (params.cwd as string | undefined)?.length ? params.cwd : conn.cwd,
      mode: (params.mode as string | undefined) ?? conn.mode,
      effort: (params.effort as ThinkingEffort | undefined) ?? conn.effort,
    };
  }

  const threadScoped: string[] = [
    DILIGENT_CLIENT_REQUEST_METHODS.RESULT_READ,
    DILIGENT_CLIENT_REQUEST_METHODS.FILE_READ,
    DILIGENT_CLIENT_REQUEST_METHODS.TURN_START,
    DILIGENT_CLIENT_REQUEST_METHODS.TURN_INTERRUPT,
    DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER,
    DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER_CANCEL,
    DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER_UPDATE,
    DILIGENT_CLIENT_REQUEST_METHODS.THREAD_COMPACT_START,
    DILIGENT_CLIENT_REQUEST_METHODS.MODE_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.EFFORT_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.FAST_MODE_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.THREAD_READ,
    DILIGENT_CLIENT_REQUEST_METHODS.MEMORY_LIST,
    DILIGENT_CLIENT_REQUEST_METHODS.MEMORY_UPDATE,
    DILIGENT_CLIENT_REQUEST_METHODS.TOOLS_LIST,
    DILIGENT_CLIENT_REQUEST_METHODS.TOOLS_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.SKILLS_LIST,
    DILIGENT_CLIENT_REQUEST_METHODS.SKILLS_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.EXPERIMENTS_LIST,
    DILIGENT_CLIENT_REQUEST_METHODS.EXPERIMENTS_SET,
    DILIGENT_CLIENT_REQUEST_METHODS.SUBAGENTS_LIST,
    DILIGENT_CLIENT_REQUEST_METHODS.SUBAGENTS_SET,
  ];

  if (threadScoped.includes(method)) {
    const threadId = params.threadId as string | undefined;
    return {
      ...params,
      threadId: threadId?.length ? threadId : (conn.currentThreadId ?? undefined),
    };
  }

  return params;
}

// ─── Request dispatcher ──────────────────────────────────────────────────────

/**
 * Routes a validated DiligentClientRequest to the appropriate handler.
 * Extracted from DiligentAppServer to keep server.ts focused on lifecycle,
 * state management, and connection tracking.
 */
export async function dispatchClientRequest(
  ctx: ClientRequestDispatchContext,
  connectionId: string,
  request: DiligentClientRequest,
): Promise<unknown> {
  // Revoke before any async settings write; indirect reloads share the same boundary.
  if (["tools/set", "skills/set", "experiments/set", "subagents/set", "config/reload"].includes(request.method)) {
    for (const runtime of ctx.threadHandlersCtx.threads.values()) runtime.goalCreation = undefined;
  }
  switch (request.method) {
    case DILIGENT_CLIENT_REQUEST_METHODS.INITIALIZE: {
      if (request.params.protocolVersion !== 1) {
        throw Object.assign(
          new Error(`Unsupported protocolVersion: ${request.params.protocolVersion}. Only version 1 is supported.`),
          { code: -32602 },
        );
      }
      const extra = (await ctx.getInitializeResult?.()) ?? {};
      const conn = ctx.getConnection(connectionId);
      if (conn) conn.interactiveTerminal = request.params.interactiveTerminal === true && ctx.terminalAvailable;
      return {
        serverName: ctx.serverName,
        serverVersion: ctx.serverVersion,
        protocolVersion: 1,
        capabilities: {
          supportsFollowUp: true,
          supportsApprovals: true,
          supportsUserInput: true,
          goals: true,
        },
        ...extra,
      };
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_START:
    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_RESUME: {
      const conn = ctx.getConnection(connectionId);
      const selection = (conn?.threadSelection ?? 0) + 1;
      if (conn) conn.threadSelection = selection;
      let result: { threadId: string } | { found: boolean; threadId?: string };
      if (request.method === DILIGENT_CLIENT_REQUEST_METHODS.THREAD_START) {
        result = await handleThreadStart(ctx.threadHandlersCtx, request.params);
      } else {
        result = await handleThreadResume(ctx.threadHandlersCtx, request.params);
      }
      // A slow restore must not become the implicit target after a newer navigation.
      if (result.threadId && conn?.threadSelection === selection) {
        ctx.setConnectionCurrentThreadId(connectionId, result.threadId);
      }
      return result;
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_LIST:
      return handleThreadList(
        ctx.threadHandlersCtx,
        request.params.limit,
        request.params.includeChildren,
        request.params.cursor,
      );

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_READ:
      return handleThreadRead(ctx.threadHandlersCtx, request.params.threadId, request.params.includeItems);

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_TERMINAL: {
      const conn = ctx.getConnection(connectionId);
      if (!conn?.interactiveTerminal) throw new Error("Private terminal input is unavailable on this connection");
      const { threadId } = request.params;
      if (conn.currentThreadId !== threadId && ctx.turnInitiators.get(threadId) !== connectionId) {
        throw new Error("Private terminal is not in the current thread");
      }
      const registry = ctx.threadHandlersCtx.threads.get(threadId)?.shellProcesses;
      if (!registry) throw new Error("Private terminal thread is not running");
      return registry.exchangeTerminal(connectionId, request.params);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_HISTORY:
      return handleThreadHistory(ctx.threadHandlersCtx, request.params);

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_GOAL_GET:
    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_GOAL_SET: {
      const runtime = await ctx.resolveThreadRuntime(request.params.threadId);
      const goal = await ctx.threadHandlersCtx.ensureGoal?.(runtime);
      if (!goal) throw new Error("Goal mode is unavailable");
      if (runtime.isChildSession) throw new Error("Goals belong to root threads, not child sessions");
      if (request.method === DILIGENT_CLIENT_REQUEST_METHODS.THREAD_GOAL_SET) {
        runtime.goalCreation = undefined;
        const config = ctx.threadHandlersCtx.getGoalsConfig?.();
        await goal.change(request.params, {
          idle: !runtime.isRunning && !runtime.turnWork,
          enabled: config?.enabled !== false,
          mode: runtime.mode,
          defaultMaxTurns: config?.defaultMaxTurns,
        });
      }
      return goal.snapshot();
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_COMPACT_START:
      return handleThreadCompactStart(ctx.threadHandlersCtx, request.params.threadId);

    case DILIGENT_CLIENT_REQUEST_METHODS.TURN_START:
      return handleTurnStart(ctx.threadHandlersCtx, request.params, connectionId, ctx.turnInitiators);

    case DILIGENT_CLIENT_REQUEST_METHODS.TURN_INTERRUPT:
      return handleTurnInterrupt(ctx.threadHandlersCtx, request.params.threadId);

    case DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER:
      return handleTurnSteer(
        ctx.threadHandlersCtx,
        request.params.threadId,
        request.params.content,
        request.params.attachments,
        request.params.steerId,
      );

    case DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER_CANCEL:
      return handleTurnSteerCancel(ctx.threadHandlersCtx, request.params.threadId, request.params.steerId);

    case DILIGENT_CLIENT_REQUEST_METHODS.TURN_STEER_UPDATE:
      return handleTurnSteerUpdate(
        ctx.threadHandlersCtx,
        request.params.threadId,
        request.params.steerId,
        request.params.content,
      );

    case DILIGENT_CLIENT_REQUEST_METHODS.MODE_SET:
      return handleModeSet(ctx.threadHandlersCtx, request.params.threadId, request.params.mode);

    case DILIGENT_CLIENT_REQUEST_METHODS.EFFORT_SET:
      return handleEffortSet(ctx.threadHandlersCtx, request.params.threadId, request.params.effort);

    case DILIGENT_CLIENT_REQUEST_METHODS.FAST_MODE_SET:
      return handleFastModeSet(ctx.threadHandlersCtx, request.params.threadId, request.params.fastMode);

    case DILIGENT_CLIENT_REQUEST_METHODS.MEMORY_LIST:
      return handleMemoryList(ctx.threadHandlersCtx, request.params.threadId, request.params.limit);

    case DILIGENT_CLIENT_REQUEST_METHODS.MEMORY_UPDATE:
      return handleMemoryUpdate(ctx.threadHandlersCtx, request.params.threadId, request.params);

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_DELETE: {
      const result = await handleThreadDelete(ctx.threadHandlersCtx, request.params.threadId);
      // Drop the connection's current-thread pointer if it referenced the deleted
      // thread. Otherwise later thread-scoped requests (e.g. TOOLS_LIST) would
      // inherit a dead thread id via applySessionDefaults and fail to resolve it.
      const conn = ctx.getConnection(connectionId);
      if (conn?.currentThreadId === request.params.threadId) {
        ctx.setConnectionCurrentThreadId(connectionId, null);
      }
      return result;
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.TOOLS_LIST:
      return handleToolsList(ctx.threadHandlersCtx, request.params.threadId);

    case DILIGENT_CLIENT_REQUEST_METHODS.TOOLS_SET: {
      const manager = ctx.toolConfig;
      if (!manager) throw Object.assign(new Error("Tool config not available"), { code: -32601 });
      return handleToolsSet(ctx.threadHandlersCtx, manager, request.params.threadId, request.params);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.SKILLS_LIST: {
      const manager = ctx.skillConfig;
      if (!manager) throw Object.assign(new Error("Skill config not available"), { code: -32601 });
      return handleSkillsList(ctx.threadHandlersCtx, manager, request.params.threadId);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.SKILLS_SET: {
      const manager = ctx.skillConfig;
      if (!manager) throw Object.assign(new Error("Skill config not available"), { code: -32601 });
      return handleSkillsSet(ctx.threadHandlersCtx, manager, ctx.reloadConfig, request.params);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.EXPERIMENTS_LIST: {
      const manager = ctx.experimentConfig;
      if (!manager) throw Object.assign(new Error("Experiment config not available"), { code: -32601 });
      return handleExperimentsList(manager);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.EXPERIMENTS_SET: {
      const manager = ctx.experimentConfig;
      if (!manager) throw Object.assign(new Error("Experiment config not available"), { code: -32601 });
      return handleExperimentsSet(
        manager,
        ctx.reloadConfig,
        ctx.threadHandlersCtx.threads,
        request.params,
        () => ctx.threadHandlersCtx.getGoalsConfig?.()?.enabled !== false,
      );
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.SUBAGENTS_LIST: {
      const manager = ctx.subagentConfig;
      if (!manager) throw Object.assign(new Error("Subagent config not available"), { code: -32601 });
      return handleSubagentsList(ctx.threadHandlersCtx, manager, request.params.threadId);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.SUBAGENTS_SET: {
      const manager = ctx.subagentConfig;
      if (!manager) throw Object.assign(new Error("Subagent config not available"), { code: -32601 });
      return handleSubagentsSet(ctx.threadHandlersCtx, manager, ctx.reloadConfig, request.params);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_SUBSCRIBE: {
      const subscriptionId = ctx.subscribeToThread(connectionId, request.params.threadId);
      return { subscriptionId };
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.THREAD_UNSUBSCRIBE: {
      const ok = ctx.unsubscribeFromThread(request.params.subscriptionId);
      return { ok };
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.CONFIG_SET: {
      const connectionThreadId = ctx.getConnection(connectionId)?.currentThreadId ?? undefined;
      const targetThreadId = request.params.threadId ?? connectionThreadId;
      if (request.params.model) {
        for (const runtime of ctx.threadHandlersCtx.threads.values()) {
          if (!targetThreadId || runtime.id === targetThreadId) runtime.goalCreation = undefined;
        }
      }
      const result = await handleConfigSet(ctx.modelConfig, ctx.currentModel, request.params.model, targetThreadId);
      if (targetThreadId && result.model) {
        const runtime = await ctx.resolveThreadRuntime(targetThreadId);
        if (!sameModelRef(runtime.model, result.model)) {
          runtime.model = result.model;
          const model = resolveModel(result.model);
          const llmCompactionFn = ctx.createNativeCompaction?.(model.provider as ProviderName);
          const llmMsgStreamFn = ctx.streamFunction;
          runtime.agent?.setModel(model, llmMsgStreamFn, llmCompactionFn);
          const normalizedEffort = normalizeThinkingEffort(model, runtime.effort);
          if (normalizedEffort !== runtime.effort) {
            runtime.effort = normalizedEffort;
            runtime.agent?.setEffort(normalizedEffort);
            runtime.manager.appendEffortChange(normalizedEffort, "config");
            ctx.lastUsedEffortByCwd.set(runtime.cwd, normalizedEffort);
          }
          runtime.manager.appendModelChange(model.provider, model.modelId);
          ctx.lastUsedModelByCwd.set(runtime.cwd, result.model);
        }
      } else {
        ctx.setCurrentModel(result.model);
      }
      return result;
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.CONFIG_RELOAD: {
      const result = await handleConfigReload(
        ctx.reloadConfig,
        ctx.threadHandlersCtx.threads,
        () => ctx.threadHandlersCtx.getGoalsConfig?.()?.enabled !== false,
      );
      if (ctx.threadHandlersCtx.getGoalsConfig?.()?.enabled === false) {
        await Promise.all(
          [...ctx.threadHandlersCtx.threads.values()].map((runtime) => runtime.goal?.pause("disabled")),
        );
      }
      return result;
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.AUTH_LIST: {
      const pm = ctx.providerManager;
      const mc = ctx.modelConfig;
      if (!pm || !mc) throw Object.assign(new Error("Auth not available"), { code: -32601 });
      const providers = await buildProviderList(pm, ctx.authStore, ctx.providerAuthPresenter);
      return { providers, availableModels: mc.getAvailableModels() };
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.AUTH_SET:
      return handleAuthSet(
        ctx.providerManager,
        request.params,
        (notification) => ctx.emit(notification),
        ctx.authStore,
        ctx.providerAuthPresenter,
      );

    case DILIGENT_CLIENT_REQUEST_METHODS.AUTH_REMOVE:
      return handleAuthRemove(
        ctx.providerManager,
        request.params,
        (notification) => ctx.emit(notification),
        ctx.authStore,
        ctx.providerAuthPresenter,
      );

    case DILIGENT_CLIENT_REQUEST_METHODS.AUTH_OAUTH_START:
      return handleAuthOAuthStart({
        params: request.params,
        providerManager: ctx.providerManager,
        oauthPending: ctx.oauthPending,
        setOAuthPending: (value) => ctx.setOAuthPending(value),
        setOAuthAbortController: (controller) => ctx.setOAuthAbortController(controller),
        openBrowser: ctx.openBrowser,
        emit: (notification) => ctx.emit(notification),
        authStore: ctx.authStore,
        providerAuthPresenter: ctx.providerAuthPresenter,
      });

    case DILIGENT_CLIENT_REQUEST_METHODS.AUTH_OAUTH_CANCEL:
      return handleAuthOAuthCancel({
        params: request.params,
        oauthAbortController: ctx.oauthAbortController,
      });

    case DILIGENT_CLIENT_REQUEST_METHODS.MCP_LIST:
      return handleMcpList(ctx.threadHandlersCtx.getMcpServers);

    case DILIGENT_CLIENT_REQUEST_METHODS.MCP_LOGIN_START:
      return handleMcpLoginStart({
        server: request.params.server,
        getMcpServers: ctx.threadHandlersCtx.getMcpServers,
        emit: (notification) => ctx.emit(notification),
      });

    case DILIGENT_CLIENT_REQUEST_METHODS.MCP_LOGOUT:
      return handleMcpLogout({
        server: request.params.server,
        getMcpServers: ctx.threadHandlersCtx.getMcpServers,
      });

    case DILIGENT_CLIENT_REQUEST_METHODS.RESULT_READ: {
      const { threadId, ref, ...options } = request.params;
      const connection = ctx.getConnection(connectionId);
      if (!connection || (connection.currentThreadId !== threadId && !connection.subscriptions.has(threadId))) {
        throw new Error("result_unavailable: select or subscribe to the result's thread");
      }
      const runtime = await ctx.resolveThreadRuntime(threadId);
      if (!(runtime.isRunning && runtime.agent?.hasRetainedResult(ref)) && !runtime.manager.hasResultRef(ref)) {
        throw new Error("result_unavailable: not on this session branch");
      }
      const paths = await ctx.threadHandlersCtx.resolvePaths(runtime.cwd);
      const { results } = sessionOutputStore(paths.sessions, ctx.threadHandlersCtx.toolOutputStore);
      if (!results) throw new Error("result_unavailable: the host does not retain result references");
      return results.page(threadId, ref, options, new AbortController().signal);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.FILE_READ: {
      const cwd = await resolveFilePreviewCwd(
        ctx.threadHandlersCtx,
        request.params.threadId,
        ctx.getConnection(connectionId)?.cwd ?? ctx.cwd ?? process.cwd(),
      );
      return readFilePreview(cwd, request.params.path);
    }

    case DILIGENT_CLIENT_REQUEST_METHODS.IMAGE_UPLOAD: {
      const conn = ctx.getConnection(connectionId);
      const effectiveThreadId = request.params.threadId ?? conn?.currentThreadId ?? undefined;
      const attachment = await handleImageUpload({
        params: request.params,
        threadId: effectiveThreadId,
        cwd: conn?.cwd ?? ctx.cwd ?? process.cwd(),
        toImageUrl: ctx.toImageUrl,
      });
      return { attachment };
    }
  }
}
