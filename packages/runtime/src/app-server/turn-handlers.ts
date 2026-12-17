// @summary Turn lifecycle request handlers: turn start, interrupt, and steer

import { toSerializableError } from "@diligent/core/agent";
import { resolveModel, sameModelRef } from "@diligent/core/model-registry";
import { createLogger } from "@diligent/logging";
import type { GoalController, GoalWorkScope } from "../goals/controller";
import type { GoalToolHost } from "../goals/tools";
import { runCombinedHooks } from "../hooks/runner";
import { resolvePersistedLocalImagePath, toPersistedLocalImagePath } from "../infrastructure/local-image-loader";
import {
  DILIGENT_SERVER_NOTIFICATION_METHODS,
  type SupportedImageMediaType,
  type TurnStartParams,
  type UserMessage,
} from "../protocol/index";
import type { SessionRunOutcome } from "../session/types";
import { generateEntryId } from "../session/types";
import { resetTurnRuntimeState, type ThreadHandlersContext, type ThreadRuntime } from "./thread-handlers";
import { prepareVideoInput } from "./video-input";

const BUILTIN_COMMAND_NAMES = new Set([
  "goal",
  "help",
  "model",
  "provider",
  "tools",
  "new",
  "resume",
  "delete",
  "status",
  "compact",
  "clear",
  "exit",
  "version",
  "config",
  "cost",
  "bug",
  "reload",
  "skills",
]);

const logger = createLogger({ scope: "runtime.app-server.turn" });

interface GoalTurnOptions {
  goal: GoalController;
  isCurrent?: () => boolean;
}

function parseSlashSkillInvocation(
  message: string,
  skillNames: Set<string>,
): { skillName: string; args: string } | null {
  const trimmed = message.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;

  const withoutSlash = trimmed.slice(1);
  if (!withoutSlash) return null;

  const spaceIdx = withoutSlash.indexOf(" ");
  const commandName = (spaceIdx === -1 ? withoutSlash : withoutSlash.slice(0, spaceIdx)).trim();
  if (!commandName || BUILTIN_COMMAND_NAMES.has(commandName) || !skillNames.has(commandName)) return null;

  const args = spaceIdx === -1 ? "" : withoutSlash.slice(spaceIdx + 1).trim();
  return { skillName: commandName, args };
}

function normalizeLocalImageAttachment(
  attachment: { type: "local_image"; path: string; mediaType: SupportedImageMediaType; fileName?: string },
  cwd: string,
): { type: "local_image"; path: string; mediaType: SupportedImageMediaType; fileName?: string } {
  const absolutePath = resolvePersistedLocalImagePath(attachment.path, cwd);
  return {
    ...attachment,
    path: toPersistedLocalImagePath(absolutePath, cwd),
  };
}

/**
 * Reserve the active turn and its abort controller. Session and model changes happen only
 * after the preceding execution has settled in handleTurnStart.
 */
async function initializeTurnRuntime(
  ctx: ThreadHandlersContext,
  params: TurnStartParams,
  connectionId: string | undefined,
  turnInitiators: Map<string, string>,
  internal?: GoalTurnOptions,
): Promise<{ runtime: ThreadRuntime; turnId: string } | null> {
  const runtime = await ctx.resolveThreadRuntime(params.threadId);
  if (!internal) {
    runtime.goalCreation = undefined;
    runtime.pendingUserStarts = (runtime.pendingUserStarts ?? 0) + 1;
  }
  try {
    await ctx.ensureGoal?.(runtime);
    if (internal) {
      if (internal.isCurrent && !internal.isCurrent()) return null;
      if (runtime.pendingUserStarts || runtime.isRunning || internal.goal.read().goal?.status !== "active") return null;
    } else {
      if (runtime.goal?.hasChildren && !sameModelRef(params.model ?? runtime.model, runtime.manager.getCurrentModel()))
        throw new Error("Wait for goal-owned work cleanup before changing model");
      const previousTurn = runtime.currentTurnId;
      const goalOwned = !!runtime.goalScope || runtime.goal?.read().goal?.status === "active";
      if (goalOwned && runtime.isRunning && runtime.currentTurnId === previousTurn)
        await handleTurnInterrupt(ctx, runtime.id, { preserveGoal: true });
      else if (goalOwned && !runtime.isRunning) await runtime.goal?.interruptRun();
      if (runtime.isRunning) throw new Error("A turn is already running for this thread");
    }
    // Reservation is synchronous. User admission has priority over automatic admission,
    // and actual execution still waits for the previous turnWork cleanup below.
    if (connectionId) turnInitiators.set(runtime.id, connectionId);
    runtime.abortController = new AbortController();
    runtime.isRunning = true;
    const turnId = `turn-${crypto.randomUUID().slice(0, 8)}`;
    runtime.currentTurnId = turnId;
    // Lets an operator tell a second in-process runtime from a second process writing one session.
    logger.info("turn.admitted", {
      message: "Turn admitted",
      fields: { threadId: runtime.id, turnId, pid: process.pid, internal: !!internal },
    });
    return { runtime, turnId };
  } finally {
    if (!internal) runtime.pendingUserStarts = (runtime.pendingUserStarts ?? 1) - 1;
  }
}

/** Active skill names for slash disambiguation; a failed lookup sends the message as typed. */
async function loadSlashSkillNames(ctx: ThreadHandlersContext, cwd: string): Promise<Set<string>> {
  try {
    return new Set(await ctx.getSkillNames(cwd));
  } catch (error) {
    logger.warn("skill_names.failed", {
      message: "Skill names could not be loaded; slash message sent unchanged",
      fields: { cwd },
      error,
    });
    return new Set();
  }
}

/**
 * Resolve the slash-skill invocation (if any), normalize attachments, and assemble the
 * user message object that will be passed to the session manager.
 */
async function prepareTurnMessage(
  ctx: ThreadHandlersContext,
  params: TurnStartParams,
  runtime: ThreadRuntime,
): Promise<UserMessage> {
  const timestamp = Date.now();
  let slashSkill: ReturnType<typeof parseSlashSkillInvocation> = null;
  if (params.message.trimStart().startsWith("/")) {
    slashSkill = parseSlashSkillInvocation(params.message, await loadSlashSkillNames(ctx, runtime.cwd));
  }
  let messageForTurn: string;
  if (slashSkill) {
    let followUpInstruction: string = "After loading the skill, continue with the user's request.";
    if (slashSkill.args) {
      followUpInstruction = `After loading the skill, continue with this additional user instruction:\n${slashSkill.args}`;
    }
    messageForTurn = [
      `The user invoked /${slashSkill.skillName}.`,
      `Before any other action, call the "skill" tool with {"name":"${slashSkill.skillName}"}.`,
      followUpInstruction,
    ].join("\n\n");
  } else {
    messageForTurn = params.message;
  }

  const normalizedAttachments = params.attachments?.map((attachment) =>
    normalizeLocalImageAttachment(attachment, runtime.cwd),
  );

  let content: UserMessage["content"] = messageForTurn;
  if (params.content && params.content.length > 0) {
    content = params.content as UserMessage["content"];
  } else if (normalizedAttachments && normalizedAttachments.length > 0) {
    const textBlocks: Array<{ type: "text"; text: string }> = [];
    if (messageForTurn.trim().length > 0) textBlocks.push({ type: "text", text: messageForTurn });
    content = [...textBlocks, ...normalizedAttachments] as UserMessage["content"];
  }

  return { role: "user", content, timestamp };
}

/**
 * Collect and run UserPromptSubmit hooks (shell + plugin). If a hook blocks the prompt,
 * emit error/turn-end notifications and return null. If a hook supplies additional
 * context, prepend it to the user message and return the augmented message.
 */
async function applyUserPromptHooks(
  ctx: ThreadHandlersContext,
  params: TurnStartParams,
  runtime: ThreadRuntime,
  userMessage: UserMessage,
  turnId: string,
  userMessageId: string,
): Promise<UserMessage | null> {
  const { content } = userMessage;
  const shellHandlers = ctx.hooks?.UserPromptSubmit ?? [];
  const { onUserPromptSubmit: pluginHandlers } = await ctx.getPluginHooks(runtime.cwd);
  if (runtime.currentTurnId !== turnId) return null;

  if (shellHandlers.length === 0 && pluginHandlers.length === 0) {
    return userMessage;
  }

  const hookInput = {
    session_id: runtime.manager.sessionId,
    transcript_path: runtime.manager.sessionPath ?? "",
    cwd: runtime.cwd,
    hook_event_name: "UserPromptSubmit",
    permission_mode: runtime.mode,
    user_id: runtime.currentTurnUserId,
    user_message_id: userMessageId,
    prompt: typeof content === "string" ? content : params.message,
  };

  const hookResult = await runCombinedHooks(shellHandlers, pluginHandlers, hookInput, runtime.cwd);
  if (runtime.currentTurnId !== turnId) return null;

  if (hookResult.blocked) {
    runtime.turnWork = undefined;
    resetTurnRuntimeState(runtime);
    await ctx.emit({
      method: DILIGENT_SERVER_NOTIFICATION_METHODS.ERROR,
      params: {
        threadId: runtime.id,
        error: { message: hookResult.reason ?? "Prompt blocked by hook", name: "HookBlocked" },
        fatal: false,
      },
    });
    if (runtime.currentTurnId !== null) return null;
    await ctx.emit({
      method: DILIGENT_SERVER_NOTIFICATION_METHODS.TURN_COMPLETED,
      params: { threadId: runtime.id, turnId },
    });
    if (runtime.currentTurnId === null)
      await ctx.emit({
        method: DILIGENT_SERVER_NOTIFICATION_METHODS.THREAD_STATUS_CHANGED,
        params: { threadId: runtime.id, status: "idle" },
      });
    return null;
  }

  if (hookResult.additionalContext) {
    const originalText = typeof content === "string" ? content : params.message;
    const augmentedContent = `${hookResult.additionalContext}\n\n${originalText}`;
    return { ...userMessage, content: augmentedContent as UserMessage["content"] };
  }

  return userMessage;
}

export async function handleTurnStart(
  ctx: ThreadHandlersContext,
  params: TurnStartParams,
  connectionId: string | undefined,
  turnInitiators: Map<string, string>,
  internal?: GoalTurnOptions,
): Promise<{ accepted: true; userMessageId?: string }> {
  const reserved = await initializeTurnRuntime(ctx, params, connectionId, turnInitiators, internal);
  if (!reserved) return { accepted: true };
  const { runtime, turnId } = reserved;
  const controller = runtime.abortController!;
  const previousWork = runtime.turnWork ?? Promise.resolve();
  let resolveWork!: () => void;
  const work = new Promise<void>((resolve) => {
    resolveWork = resolve;
  });
  runtime.turnWork = work;
  const finishWork = () => {
    // A cancelled queued start must not let its successor overtake the old execution.
    void previousWork.then(() => {
      if (runtime.turnWork === work) {
        runtime.turnWork = undefined;
        if (runtime.currentTurnId === null) resetTurnRuntimeState(runtime);
      }
      resolveWork();
      if (!consuming) runtime.goal?.wake();
    });
  };
  // biome-ignore lint/plugin/no-tiny-function: eight checks must agree on what the current turn is
  const isCurrent = () => runtime.currentTurnId === turnId && !controller.signal.aborted;
  const createGoal: NonNullable<GoalToolHost["create"]> = async (input, signal) => {
    signal.throwIfAborted();
    if (internal || runtime.isChildSession || runtime.goalCreation?.create !== createGoal || !isCurrent())
      throw new Error("Goal creation requires the current root user turn");
    if (ctx.getGoalsConfig?.()?.enabled === false) throw new Error("Goal mode is disabled");
    if (runtime.mode === "plan") throw new Error("Goal execution is unavailable in plan mode");
    if (!runtime.goal) throw new Error("Goal mode is unavailable");
    if (creation.pending || runtime.goal.read().goal)
      throw new Error("A goal already exists or is pending; use /goal to manage it");
    creation.pending = { objective: input.objective };
    return { status: "pending", ...creation.pending };
  };
  const creation: NonNullable<ThreadRuntime["goalCreation"]> = { connectionId, create: createGoal };
  let consuming = false;
  let scope: GoalWorkScope | undefined;
  let unsubscribeUsage = () => {};
  let unlinkAbort = () => {};
  let hasActivity = !internal;
  let goal: GoalController | undefined;
  let outcome: SessionRunOutcome = { status: "interrupted" };
  try {
    await ctx.emit({
      method: DILIGENT_SERVER_NOTIFICATION_METHODS.THREAD_STATUS_CHANGED,
      params: { threadId: runtime.id, status: "busy" },
    });
    if (!isCurrent()) return { accepted: true };
    await ctx.emit({
      method: DILIGENT_SERVER_NOTIFICATION_METHODS.TURN_STARTED,
      params: { threadId: runtime.id, turnId },
    });
    await previousWork;
    if (!isCurrent()) return { accepted: true };

    goal = internal?.goal ?? (runtime.goal?.read().goal?.status === "active" ? runtime.goal : undefined);

    runtime.runningEffortSnapshot = runtime.effort;
    runtime.runningFastModeSnapshot = runtime.fastMode ?? false;
    runtime.runningModelSnapshot = params.model ?? runtime.model;
    runtime.currentTurnUserId = ctx.getUserId(connectionId);

    const effectiveModel = runtime.runningModelSnapshot;
    const lastRecordedModel = runtime.manager.getCurrentModel();
    if (!sameModelRef(effectiveModel, lastRecordedModel)) {
      if (runtime.goal?.hasChildren) throw new Error("Wait for goal-owned work cleanup before changing model");
      const model = resolveModel(effectiveModel);
      runtime.manager.appendModelChange(model.provider, model.modelId);
      runtime.model = effectiveModel;
      runtime.agent = undefined; // force rebuild so per-turn model overrides update the provider stream
    }

    if (goal) await goal.waitForChildren(controller.signal);
    if (!isCurrent()) return { accepted: true };

    const userItemId = generateEntryId();
    let userMessage: UserMessage | null;
    if (internal) {
      userMessage = { role: "user", content: params.message, timestamp: Date.now() };
    } else {
      userMessage = await prepareTurnMessage(ctx, params, runtime);
      if (!isCurrent()) return { accepted: true };
      userMessage = await applyUserPromptHooks(ctx, params, runtime, userMessage, turnId, userItemId);
      if (userMessage && !runtime.isChildSession) {
        let text = params.message;
        if (params.content?.length)
          text = params.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
        prepareVideoInput(userMessage, text, effectiveModel, runtime.id, ctx.confirmVideoUpload);
      }
    }
    if (!userMessage || !isCurrent()) return { accepted: true };
    if (goal) {
      scope = (await goal.beginRun()) ?? undefined;
      if ((!scope && internal) || !isCurrent()) return { accepted: true };
      // An explicit user message is still handled if its goal just exhausted a limit.
      if (scope) {
        runtime.goalScope = scope;
        // biome-ignore lint/plugin/no-tiny-function: listener identity: added and removed by reference
        const abort = () => controller.abort();
        scope.signal.addEventListener("abort", abort, { once: true });
        unlinkAbort = () => scope?.signal.removeEventListener("abort", abort);
        if (scope.signal.aborted) controller.abort();
        let coreTurnId = "";
        unsubscribeUsage = runtime.manager.subscribe((event) => {
          if (event.type === "turn_start") coreTurnId = event.turnId;
          if (event.type === "tool_end" && !["create_goal", "get_goal", "update_goal"].includes(event.toolName)) {
            goal!.observe(scope!.identity, {
              id: event.toolCallId,
              kind: "tool",
              text: event.output,
              isError: event.isError,
            });
          }
          if (event.type === "tool_start" || event.type === "compaction_end" || event.type === "steering_injected")
            hasActivity = true;
          if (event.type === "message_end" && event.message.role === "assistant") {
            const text = event.message.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n");
            goal!.observe(scope!.identity, { id: event.itemId, kind: "answer", text });
            hasActivity ||= event.message.content.some((block) => {
              if (block.type === "text") return !!block.text.trim();
              return block.type === "thinking" ? !!block.thinking.trim() || !!block.providerState : true;
            });
          }
          if (event.type === "usage") scope!.recordUsage({ sessionId: runtime.id, coreTurnId, ...event.usage });
        });
      }
    }
    if (!internal) runtime.goalCreation = creation;

    if (!internal)
      await ctx.emit({
        method: DILIGENT_SERVER_NOTIFICATION_METHODS.AGENT_EVENT,
        params: {
          threadId: runtime.id,
          turnId,
          event: { type: "user_message", itemId: userItemId, message: userMessage },
          threadStatus: "busy",
        },
      });
    if (!isCurrent()) return { accepted: true, userMessageId: userItemId };
    const runPromise = runtime.manager
      .runWithOutcome(userMessage, {
        signal: controller.signal,
        userMessageId: userItemId,
        ...(internal ? { internal: { source: "goal" as const } } : { observationPrompt: params.message }),
      })
      .then((result) => {
        outcome = result;
        if (controller.signal.aborted || (internal && result.status === "interrupted")) {
          controller.abort();
          throw new DOMException("Turn interrupted", "AbortError");
        }
      });
    consuming = true;
    void ctx
      .consumeTurn(
        runtime,
        runPromise.catch((error: unknown) => {
          if (controller.signal.aborted) {
            outcome = { status: "interrupted" };
          } else {
            outcome = { status: "failed", error: toSerializableError(error) };
          }
          throw error;
        }),
        turnId,
      )
      .then(async (cleanupOutcome) => {
        if (scope) await goal!.settle(scope, cleanupOutcome ?? outcome, hasActivity);
        else if (
          creation.pending &&
          (cleanupOutcome ?? outcome).status === "completed" &&
          !controller.signal.aborted &&
          runtime.goalCreation?.create === createGoal &&
          runtime.turnWork === work &&
          !runtime.isRunning &&
          !runtime.pendingUserStarts
        ) {
          // Publish only after the originating run and its session writes succeed. User
          // admission, Stop and host/config changes revoke this capability synchronously.
          const config = ctx.getGoalsConfig?.();
          await runtime.goal!.change(
            { action: "set", ...creation.pending },
            {
              idle: true,
              enabled: config?.enabled !== false,
              mode: runtime.mode,
              defaultMaxTurns: config?.defaultMaxTurns,
            },
          );
        }
      })
      .catch(async (error: unknown) => {
        await goal?.pause("runtime_error").catch(() => {});
        await ctx.emit({
          method: DILIGENT_SERVER_NOTIFICATION_METHODS.ERROR,
          params: { threadId: runtime.id, error: toSerializableError(error), fatal: false },
        });
      })
      .finally(() => {
        if (runtime.goalCreation?.create === createGoal) runtime.goalCreation = undefined;
        unsubscribeUsage();
        unlinkAbort();
        if (runtime.goalScope === scope) runtime.goalScope = undefined;
        finishWork();
      });
    return { accepted: true, userMessageId: internal ? undefined : userItemId };
  } catch (error) {
    if (controller.signal.aborted) {
      outcome = { status: "interrupted" };
    } else {
      outcome = { status: "failed", error: toSerializableError(error) };
    }
    if (isCurrent()) await ctx.consumeTurn(runtime, Promise.reject(error), turnId);
    throw error;
  } finally {
    if (!consuming) {
      if (scope) await goal!.settle(scope, outcome, hasActivity);
      if (runtime.goalCreation?.create === createGoal) runtime.goalCreation = undefined;
      unsubscribeUsage();
      unlinkAbort();
      if (runtime.goalScope === scope) runtime.goalScope = undefined;
      if (internal && runtime.currentTurnId === turnId) {
        await ctx.consumeTurn(
          runtime,
          Promise.reject(new DOMException("Goal admission cancelled", "AbortError")),
          turnId,
        );
      }
      finishWork();
    }
  }
}

export async function handleTurnInterrupt(
  ctx: ThreadHandlersContext,
  threadId?: string,
  options?: { preserveGoal?: boolean },
): Promise<{ interrupted: boolean }> {
  const runtime = await ctx.resolveThreadRuntime(threadId);
  const hadPendingCreation = !!runtime.goalCreation?.pending;
  runtime.goalCreation = undefined;
  const wasGoalActive = runtime.goal?.read().goal?.status === "active";
  const controller = runtime.abortController;
  const turnId = runtime.currentTurnId;
  if (options?.preserveGoal) await runtime.goal?.interruptRun();
  else await runtime.goal?.pause("user");
  if (!controller || !turnId || runtime.abortController !== controller || runtime.currentTurnId !== turnId)
    return { interrupted: wasGoalActive || !!controller || hadPendingCreation };
  // Retire first: synchronous abort callbacks and later cleanup cannot revive this turn.
  runtime.currentTurnId = null;
  runtime.abortController = null;
  runtime.isRunning = false;
  controller.abort();
  await ctx.emit({
    method: DILIGENT_SERVER_NOTIFICATION_METHODS.TURN_INTERRUPTED,
    params: { threadId: runtime.id, turnId },
  });
  if (runtime.currentTurnId === null) {
    await ctx.emit({
      method: DILIGENT_SERVER_NOTIFICATION_METHODS.THREAD_STATUS_CHANGED,
      params: { threadId: runtime.id, status: "idle" },
    });
  }
  return { interrupted: true };
}

export async function handleTurnSteer(
  ctx: ThreadHandlersContext,
  threadId: string | undefined,
  content: string,
  attachments?: Array<{ type: "local_image"; path: string; mediaType: SupportedImageMediaType; fileName?: string }>,
  steerId?: string,
): Promise<{ queued: true; steerId: string }> {
  const runtime = await ctx.resolveThreadRuntime(threadId);
  runtime.goalCreation = undefined;
  const normalizedAttachments = attachments?.map((attachment) =>
    normalizeLocalImageAttachment(attachment, runtime.cwd),
  );
  let messageContent: UserMessage["content"] = content;
  if (normalizedAttachments && normalizedAttachments.length > 0) {
    messageContent = [
      ...(content.trim().length > 0 ? ([{ type: "text", text: content }] as const) : []),
      ...normalizedAttachments,
    ];
  }
  const message = { role: "user" as const, content: messageContent, timestamp: Date.now() };
  if (!runtime.isChildSession) {
    prepareVideoInput(
      message,
      undefined,
      runtime.runningModelSnapshot ?? runtime.model,
      runtime.id,
      ctx.confirmVideoUpload,
    );
  }
  const queuedSteerId = runtime.manager.steer(message, steerId);
  return { queued: true, steerId: queuedSteerId };
}

export async function handleTurnSteerCancel(
  ctx: ThreadHandlersContext,
  threadId: string | undefined,
  steerId: string,
): Promise<{ cancelled: boolean }> {
  const runtime = await ctx.resolveThreadRuntime(threadId);
  const cancelled = runtime.manager.cancelPendingMessage(steerId);
  return { cancelled };
}

export async function handleTurnSteerUpdate(
  ctx: ThreadHandlersContext,
  threadId: string | undefined,
  steerId: string,
  content: string,
): Promise<{ updated: boolean }> {
  const runtime = await ctx.resolveThreadRuntime(threadId);
  const updated = runtime.manager.updatePendingMessage(steerId, content);
  return { updated };
}
