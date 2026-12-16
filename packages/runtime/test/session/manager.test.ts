// @summary Tests for session manager creation, persistence, and resumption
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopHook } from "@diligent/core/agent";
import { Agent } from "@diligent/core/agent";
import { EventStream } from "@diligent/core/event-stream";
import type { AssistantMessage, Message } from "@diligent/core/message-contract";
import type {
  FunctionToolDefinition,
  Model,
  ProviderEvent,
  ProviderResult,
  StreamFunction,
} from "@diligent/core/provider-contract";
import { ProviderError } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";
import { type LogRecord, resetDefaultLogSinkForTests, setDefaultLogSink } from "@diligent/logging";
import { resolvePaths } from "@diligent/runtime/infrastructure";
import type { SessionEntry, SessionManagerConfig } from "@diligent/runtime/session";
import {
  appendEntry,
  createSessionFile,
  deleteSession,
  readSessionFile,
  SessionManager,
} from "@diligent/runtime/session";
import { applyToolSearch } from "@diligent/runtime/tools";
import { z } from "zod";
import type { AgentEvent } from "../../src/agent-event";
import { getSessionExecutionContext, runWithSessionExecutionContext } from "../../src/session/execution-context";
import { SessionWriter } from "../../src/session/persistence";

const TEST_ROOT = join(tmpdir(), `diligent-sm-test-${Date.now()}`);
const COMPACTION_MIN_INPUT_TOKENS = 50_000;

const TEST_MODEL: Model = {
  modelId: "test-model",
  provider: "anthropic",
  contextWindow: 100_000,
  maxOutputTokens: 4096,
  supportsThinking: false,
};

function makeAssistant(text: string = "hi"): AssistantMessage {
  return makeAssistantMessage([{ type: "text", text }]);
}

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "end_turn",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    model: TEST_MODEL,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    stopReason,
    timestamp: Date.now(),
  };
}

function createProviderEventStream(outcome: AssistantMessage | Error): EventStream<ProviderEvent, ProviderResult> {
  const stream = new EventStream<ProviderEvent, ProviderResult>(
    (event) => event.type === "done" || event.type === "error",
    (event) => {
      if (event.type === "done") return { message: event.message };
      throw (event as { type: "error"; error: Error }).error;
    },
  );

  queueMicrotask(() => {
    stream.push({ type: "start" });
    if (outcome instanceof Error) {
      stream.push({ type: "error", error: outcome });
      return;
    }
    const firstText = outcome.content[0];
    if (firstText?.type === "text") {
      stream.push({ type: "text_delta", delta: firstText.text });
    }
    stream.push({ type: "done", stopReason: outcome.stopReason, message: outcome });
  });

  return stream;
}

function createMockStreamFn(responses: AssistantMessage[]): StreamFunction {
  let callIndex = 0;
  return (_model, _context, _options) => createProviderEventStream(responses[callIndex++] ?? makeAssistant());
}

async function setupDir(): Promise<string> {
  const dir = join(TEST_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const paths = resolvePaths(dir);
  await mkdir(paths.sessions, { recursive: true });
  await mkdir(paths.memory, { recursive: true });
  await mkdir(paths.skills, { recursive: true });
  return dir;
}

async function waitFor(condition: () => boolean, timeoutMs = 500): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeManagerConfig(dir: string, streamFn: StreamFunction): SessionManagerConfig {
  return {
    cwd: dir,
    paths: resolvePaths(dir),
    agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
      effort: "medium",
      llmMsgStreamFn: streamFn,
    }),
  };
}

test("runs the agent within the host observation scope using the current session identity", async () => {
  const dir = await setupDir();
  let inside = false;
  let captured: { sessionId: string; rootSessionId?: string; userId?: string } | undefined;
  const stream: StreamFunction = (...args) => {
    expect(inside).toBe(true);
    return createMockStreamFn([makeAssistant()])(...args);
  };
  const manager = new SessionManager({
    ...makeManagerConfig(dir, stream),
    getUserId: () => "user-1",
    runObserved: async (context, run) => {
      captured = context;
      inside = true;
      try {
        return await run();
      } finally {
        inside = false;
      }
    },
  });
  await manager.create();
  await manager.run({ role: "user", content: "hello", timestamp: Date.now() });
  expect(captured).toEqual({ sessionId: manager.sessionId, rootSessionId: manager.sessionId, userId: "user-1" });
  expect(inside).toBe(false);
});

test.each(["run", "runWithOutcome"] as const)(
  "%s announces busy synchronously before yielding to turn-start dispatch",
  async (method) => {
    const dir = await setupDir();
    const manager = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant()])));
    await manager.create();
    const events: AgentEvent[] = [];
    manager.subscribe((event) => events.push(event));
    const running = manager[method]({ role: "user", content: "work", timestamp: Date.now() });
    const first = events[0];
    await running;
    await manager.waitForWrites();
    expect(first).toMatchObject({ type: "status_change", status: "busy" });
  },
);

/** Collect events via subscribe, run, return events. */
async function runCollecting(mgr: SessionManager, userMsg: Message): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const unsub = mgr.subscribe((e) => events.push(e));
  await mgr.run(userMsg).catch(() => {});
  unsub();
  return events;
}

afterEach(async () => {
  resetDefaultLogSinkForTests();
  try {
    await rm(TEST_ROOT, { recursive: true, force: true });
  } catch {}
});

describe("SessionManager", () => {
  test.each(["run", "runWithOutcome"] as const)(
    "%s gives shared tools actual identity and resolves resumed child ancestry",
    async (method) => {
      const dir = await setupDir();
      const observed: Array<{ sessionId: string; rootSessionId: string; resumed: boolean }> = [];
      const observedRuns: Array<{ sessionId: string; rootSessionId?: string }> = [];
      const tool: Tool = {
        name: "observe_identity",
        description: "Observe execution identity",
        parameters: z.object({}),
        async execute() {
          const scope = getSessionExecutionContext()!;
          observed.push({ sessionId: scope.sessionId, rootSessionId: scope.rootSessionId, resumed: scope.resumed });
          return { output: "observed" };
        },
      };
      const build = (parentSession?: string) => ({
        cwd: dir,
        paths: resolvePaths(dir),
        parentSession,
        runObserved: async (
          context: { sessionId: string; rootSessionId?: string },
          run: () => Promise<import("../../src/session/types").SessionRunOutcome>,
        ) => {
          observedRuns.push(context);
          return run();
        },
        agent: new Agent(TEST_MODEL, [], [tool], {
          llmMsgStreamFn: createMockStreamFn([
            makeAssistantMessage([{ type: "tool_call", id: "identity", name: tool.name, input: {} }], "tool_use"),
            makeAssistant(),
          ]),
        }),
      });
      const parent = new SessionManager(build());
      await parent.create();
      const child = new SessionManager(build(parent.sessionId));
      await child.create();
      await child.waitForWrites();
      const resumed = new SessionManager(build());
      expect(await resumed.resume({ sessionId: child.sessionId })).toBe(true);
      await runWithSessionExecutionContext(
        {
          sessionId: "unrelated",
          rootSessionId: "unrelated",
          resumed: false,
          rootRequest: { sessionId: "unrelated", requestId: "unrelated" },
        },
        () => resumed[method]({ role: "user", content: "observe", timestamp: Date.now() }),
      );
      expect(observed).toEqual([{ sessionId: child.sessionId, rootSessionId: parent.sessionId, resumed: true }]);
      expect(observedRuns).toEqual([
        { sessionId: child.sessionId, rootSessionId: parent.sessionId, userId: undefined },
      ]);
      await resumed.waitForWrites();
    },
  );

  test("create() starts with empty session", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    await mgr.create();
    expect(mgr.entryCount).toBe(0);
    expect(mgr.getContext()).toEqual([]);
  });

  test("run() calls agentLoop and persists messages", async () => {
    const dir = await setupDir();
    const response = makeAssistant("hello!");
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([response])));
    await mgr.create();

    const userMsg: Message = { role: "user", content: "test", timestamp: Date.now() };
    const events = await runCollecting(mgr, userMsg);

    // Wait for async writes to complete
    await mgr.waitForWrites();

    // Should have persisted user + assistant messages
    expect(mgr.entryCount).toBeGreaterThanOrEqual(2);

    // Session file should exist after session creation
    expect(mgr.sessionPath).not.toBeNull();

    // Read back from disk
    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0].type).toBe("message");
    // Assistant entries carry the model call timing measured by the agent loop.
    const assistant = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
    if (assistant?.type !== "message" || assistant.message.role !== "assistant") throw new Error("expected assistant");
    expect(assistant.message.timing).toMatchObject({
      requestStartedAt: expect.any(Number),
      totalMs: expect.any(Number),
    });
    expect(assistant.message.timing?.firstOutputMs).toBeGreaterThanOrEqual(0);

    // Events should include turn lifecycle
    expect(events.some((e) => e.type === "turn_start")).toBe(true);
  });

  test("runWithOutcome() reports normal completion", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant("done")])));
    await mgr.create();

    const outcome = await mgr.runWithOutcome({ role: "user", content: "hello", timestamp: Date.now() });

    expect(outcome).toEqual({ status: "completed" });
  });

  test("runWithOutcome() rejects a second run while one is active and persists nothing for it", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant("first")])));
    await mgr.create();

    const first = mgr.runWithOutcome({ role: "user", content: "first", timestamp: Date.now() });
    await expect(mgr.runWithOutcome({ role: "user", content: "second", timestamp: Date.now() })).rejects.toThrow(
      "already running",
    );
    expect(await first).toEqual({ status: "completed" });
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    const userContents = entries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
    );
    expect(userContents).toEqual(["first"]);
    expect(await mgr.runWithOutcome({ role: "user", content: "after", timestamp: Date.now() })).toEqual({
      status: "completed",
    });
  });

  test("Stop lifecycle output never becomes a user turn or provider rerun", async () => {
    const dir = await setupDir();
    let providerCalls = 0;
    let stopCalls = 0;
    const streamFn: StreamFunction = () => {
      providerCalls += 1;
      return createProviderEventStream(makeAssistant(`response ${providerCalls}`));
    };
    const mgr = new SessionManager({
      ...makeManagerConfig(dir, streamFn),
      onStop: (async () => {
        stopCalls += 1;
        if (stopCalls === 1) {
          return {
            continueWith: {
              role: "user",
              content: "legacy Stop feedback must be ignored",
              timestamp: Date.now(),
            },
          };
        }
        return undefined;
      }) as never,
    });
    await mgr.create();

    await mgr.run({ role: "user", content: "hello", timestamp: Date.now() });
    await mgr.waitForWrites();

    expect(providerCalls).toBe(1);
    expect(stopCalls).toBe(1);
    expect(mgr.getContext().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(
      mgr
        .getContext()
        .some((message) => message.role === "user" && message.content === "legacy Stop feedback must be ignored"),
    ).toBe(false);
  });

  test("persists loop-hook context internally without publishing or exposing it", async () => {
    const dir = await setupDir();
    const providerContexts: Message[][] = [];
    const hook: AgentLoopHook = {
      id: "test-context",
      beforeTurn: () => [{ source: "test-context", content: "internal policy" }],
    };
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        loopHooks: [hook],
        llmMsgStreamFn: (_model, context) => {
          providerContexts.push([...context.messages]);
          return createProviderEventStream(makeAssistant("done"));
        },
      }),
    });
    await mgr.create();

    const events = await runCollecting(mgr, { role: "user", content: "visible", timestamp: Date.now() });
    await mgr.waitForWrites();
    const { entries } = await readSessionFile(mgr.sessionPath!);
    const internal = entries.find(
      (entry) => entry.type === "message" && entry.visibility === "internal" && entry.source === "test-context",
    );

    expect(internal?.type === "message" ? internal.message.content : undefined).toBe("internal policy");
    expect(
      providerContexts[0].some((message) => message.role === "user" && message.content === "internal policy"),
    ).toBe(true);
    expect(mgr.getContext().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(events.some((event) => (event as { type: string }).type === "context_injected")).toBe(false);
  });

  test("run() preserves conversation context across turns", async () => {
    const dir = await setupDir();
    const r1 = makeAssistant("first response");
    const r2 = makeAssistant("second response");
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([r1, r2])));
    await mgr.create();

    // First message
    await mgr.run({ role: "user", content: "hello", timestamp: Date.now() });
    await mgr.waitForWrites();

    // Second message
    await mgr.run({ role: "user", content: "more", timestamp: Date.now() });
    await mgr.waitForWrites();

    // Context should have all messages
    const ctx = mgr.getContext();
    expect(ctx.length).toBeGreaterThanOrEqual(4); // user, assistant, user, assistant
  });

  test("runWithOutcome() reports and persists a provider failure before streaming", async () => {
    const dir = await setupDir();
    const logs: LogRecord[] = [];
    setDefaultLogSink((record) => logs.push(record));
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          throw new Error("provider failed");
        },
      }),
    });
    await mgr.create();

    const outcome = await mgr.runWithOutcome({ role: "user", content: "will fail", timestamp: Date.now() });
    await mgr.waitForWrites();

    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe("provider failed");
    }

    expect(mgr.entryCount).toBe(2);
    expect(mgr.getContext()).toEqual([{ role: "user", content: "will fail", timestamp: expect.any(Number) }]);

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.type === "message" ? entries[0].message.role : null).toBe("user");
    expect(entries[1]?.type).toBe("error");
    if (entries[1]?.type === "error") {
      expect(entries[1].fatal).toBe(false);
      expect(entries[1].error.message).toBe("provider failed");
    }
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        scope: "runtime.session",
        event: "run_failed",
        sessionId: mgr.sessionId,
        message: expect.stringContaining("[SessionManager] Run error"),
        error: expect.objectContaining({ message: "provider failed" }),
      }),
    );
  });

  test("run() compatibility wrapper resolves after a recorded provider failure", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
        llmMsgStreamFn: () => {
          throw new Error("provider failed");
        },
      }),
    });
    await mgr.create();

    await expect(mgr.run({ role: "user", content: "will fail", timestamp: Date.now() })).resolves.toBeUndefined();
  });

  test("run() persists user message before provider response completes", async () => {
    const dir = await setupDir();
    let releaseProvider: (() => void) | undefined;
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          const stream = new EventStream<ProviderEvent, ProviderResult>(
            (event) => event.type === "done" || event.type === "error",
            (event) => {
              if (event.type === "done") return { message: event.message };
              throw (event as { type: "error"; error: Error }).error;
            },
          );
          stream.push({ type: "start" });
          releaseProvider = () => stream.push({ type: "done", stopReason: "end_turn", message: makeAssistant("done") });
          return stream;
        },
      }),
    });
    await mgr.create();

    const runPromise = mgr.run({ role: "user", content: "visible immediately", timestamp: Date.now() });

    await waitFor(() => releaseProvider !== undefined);
    await mgr.waitForWrites();
    const beforeCompletion = await readSessionFile(mgr.sessionPath!);
    expect(beforeCompletion.entries).toHaveLength(1);
    expect(beforeCompletion.entries[0]?.type === "message" ? beforeCompletion.entries[0].message : null).toMatchObject({
      role: "user",
      content: "visible immediately",
    });

    releaseProvider?.();
    await runPromise;
  });

  test("run() persists staged user message and non-fatal error when provider fails after streaming starts", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          const stream = new EventStream<ProviderEvent, ProviderResult>(
            (event) => event.type === "done" || event.type === "error",
            (event) => {
              if (event.type === "done") return { message: event.message };
              throw (event as { type: "error"; error: Error }).error;
            },
          );

          queueMicrotask(() => {
            stream.push({ type: "start" });
            stream.push({ type: "text_delta", delta: "partial" });
            stream.push({ type: "error", error: new Error("stream exploded") });
          });

          return stream;
        },
      }),
    });
    await mgr.create();

    const events = await runCollecting(mgr, { role: "user", content: "will partly fail", timestamp: Date.now() });
    await mgr.waitForWrites();

    const context = mgr.getContext();
    expect(context).toHaveLength(1);
    expect(context[0]?.role).toBe("user");
    expect(context[0]?.content).toBe("will partly fail");
    expect(events.some((event) => event.type === "message_start")).toBe(true);
    expect(events.some((event) => event.type === "message_end")).toBe(false);

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.type === "message" ? entries[0].message.role : null).toBe("user");
    expect(entries[1]?.type).toBe("error");
    if (entries[1]?.type === "error") {
      expect(entries[1].fatal).toBe(false);
      expect(entries[1].error.message).toBe("stream exploded");
    }
  });

  test("run() persists structured provider error information from agent error events", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          throw new ProviderError(
            "provider overloaded",
            "overloaded",
            false,
            undefined,
            529,
            Object.assign(new Error("provider overloaded"), { code: "overloaded_error" }),
          );
        },
      }),
    });
    await mgr.create();

    await mgr.run({ role: "user", content: "show details", timestamp: Date.now() });
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    const errorEntry = entries.find((entry) => entry.type === "error");
    expect(errorEntry).toBeDefined();
    if (errorEntry?.type === "error") {
      expect(errorEntry.fatal).toBe(false);
      expect(errorEntry.error.message).toBe("provider overloaded");
      expect(errorEntry.error.code).toBe("overloaded_error");
      expect(errorEntry.error.providerErrorType).toBe("overloaded");
      expect(errorEntry.error.isRetryable).toBe(false);
      expect(errorEntry.error.statusCode).toBe(529);
    }
  });

  test("run() logs provider error code when available", async () => {
    const dir = await setupDir();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          throw new ProviderError(
            "provider failed",
            "overloaded",
            false,
            undefined,
            529,
            Object.assign(new Error("provider failed"), { code: "overloaded_error" }),
          );
        },
      }),
    });
    await mgr.create();

    try {
      await mgr.run({ role: "user", content: "show code", timestamp: Date.now() });
      await mgr.waitForWrites();

      const joinedLogs = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(joinedLogs).toContain("code=overloaded_error");
      expect(joinedLogs).toContain("status=529");
      expect(joinedLogs).toContain("type=overloaded");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("getContext() exposes staged turn messages while a turn is running", async () => {
    const dir = await setupDir();
    let releaseDone: (() => void) | null = null;
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: () => {
          const stream = new EventStream<ProviderEvent, ProviderResult>(
            (event) => event.type === "done" || event.type === "error",
            (event) => {
              if (event.type === "done") return { message: event.message };
              throw (event as { type: "error"; error: Error }).error;
            },
          );
          queueMicrotask(() => {
            stream.push({ type: "start" });
            stream.push({ type: "text_delta", delta: "partial" });
          });
          releaseDone = () => {
            stream.push({ type: "done", stopReason: "end_turn", message: makeAssistant("completed") });
          };
          return stream;
        },
      }),
    });
    await mgr.create();

    const runPromise = mgr.run({ role: "user", content: "in flight", timestamp: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mgr.getContext().map((msg) => msg.role)).toEqual(["user"]);
    expect(mgr.entryCount).toBe(1);

    if (releaseDone) releaseDone();
    await runPromise;
    await mgr.waitForWrites();

    expect(mgr.getContext().map((msg) => msg.role)).toEqual(["user", "assistant"]);
    expect(mgr.entryCount).toBe(2);
  });

  test("run() persists assistant tool requests before tool execution finishes", async () => {
    const dir = await setupDir();
    let releaseTool: (() => void) | null = null;
    const blockingTool: Tool = {
      name: "hold",
      description: "Block until released",
      parameters: z.object({}),
      async execute() {
        await new Promise<void>((resolve) => {
          releaseTool = resolve;
        });
        return { output: "released" };
      },
    };

    let providerCallCount = 0;
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [blockingTool], {
        effort: "medium",
        llmMsgStreamFn: ((_model, _context, _options) => {
          if (providerCallCount++ === 0) {
            return createProviderEventStream(
              makeAssistantMessage([{ type: "tool_call", id: "tc_hold", name: "hold", input: {} }], "tool_use"),
            );
          }

          return createProviderEventStream(makeAssistant("done"));
        }) as StreamFunction,
      }),
    });
    await mgr.create();

    const runPromise = mgr.run({ role: "user", content: "run hold", timestamp: Date.now() });

    await waitFor(() => releaseTool !== null);
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe("message");
    expect(entries[0]?.type === "message" ? entries[0].message.role : null).toBe("user");
    expect(entries[1]?.type === "message" ? entries[1].message.role : null).toBe("assistant");
    if (entries[1]?.type === "message" && entries[1].message.role === "assistant") {
      expect(entries[1].message.stopReason).toBe("tool_use");
      expect(entries[1].message.content.some((block) => block.type === "tool_call")).toBe(true);
    }

    releaseTool?.();
    await runPromise;
    await mgr.waitForWrites();
  });

  test("run() persists tool results before the final assistant message completes", async () => {
    const dir = await setupDir();
    const fastTool: Tool = {
      name: "echo",
      description: "Return a fixed result",
      parameters: z.object({}),
      async execute() {
        return { output: "tool-finished" };
      },
    };

    let releaseFinalAssistant: (() => void) | null = null;
    let providerCallCount = 0;
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [fastTool], {
        effort: "medium",
        llmMsgStreamFn: ((_model, _context, _options) => {
          if (providerCallCount++ === 0) {
            return createProviderEventStream(
              makeAssistantMessage([{ type: "tool_call", id: "tc_echo", name: "echo", input: {} }], "tool_use"),
            );
          }

          const stream = new EventStream<ProviderEvent, ProviderResult>(
            (event) => event.type === "done" || event.type === "error",
            (event) => {
              if (event.type === "done") return { message: event.message };
              throw (event as { type: "error"; error: Error }).error;
            },
          );

          queueMicrotask(() => {
            stream.push({ type: "start" });
            stream.push({ type: "text_delta", delta: "waiting" });
          });

          releaseFinalAssistant = () => {
            stream.push({ type: "done", stopReason: "end_turn", message: makeAssistant("final answer") });
          };
          return stream;
        }) as StreamFunction,
      }),
    });
    await mgr.create();

    const runPromise = mgr.run({ role: "user", content: "run echo", timestamp: Date.now() });

    await waitFor(() => releaseFinalAssistant !== null);
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries).toHaveLength(3);
    expect(entries[0]?.type === "message" ? entries[0].message.role : null).toBe("user");
    expect(entries[1]?.type === "message" ? entries[1].message.role : null).toBe("assistant");
    expect(entries[2]?.type === "message" ? entries[2].message.role : null).toBe("tool_result");
    if (entries[2]?.type === "message" && entries[2].message.role === "tool_result") {
      expect(entries[2].message.toolName).toBe("echo");
      expect(entries[2].message.output).toBe("tool-finished");
    }

    releaseFinalAssistant?.();
    await runPromise;
    await mgr.waitForWrites();

    const finalSession = await readSessionFile(mgr.sessionPath!);
    expect(finalSession.entries).toHaveLength(4);
    expect(finalSession.entries[3]?.type === "message" ? finalSession.entries[3].message.role : null).toBe("assistant");
  });

  test("resume() loads session from disk", async () => {
    const dir = await setupDir();
    const response = makeAssistant("remembered");
    const mgr1 = new SessionManager(makeManagerConfig(dir, createMockStreamFn([response])));
    await mgr1.create();

    // Run a conversation
    await mgr1.run({ role: "user", content: "remember this", timestamp: Date.now() });
    await mgr1.waitForWrites();

    // Create new manager and resume
    const mgr2 = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant()])));
    const resumed = await mgr2.resume({ mostRecent: true });
    expect(resumed).toBe(true);

    // Should have loaded the previous entries
    const ctx = mgr2.getContext();
    expect(ctx.length).toBeGreaterThanOrEqual(2);
    expect(ctx[0].role).toBe("user");
  });

  test.each(["configure_rare", "unmatched_query"])(
    "preserves discovered schemas through tool execution, persistence, and resumed provider context (%s)",
    async (query) => {
      const dir = await setupDir();
      const inputSchema: FunctionToolDefinition["inputSchema"] = {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      };
      const tools = applyToolSearch(
        [
          {
            name: "configure_rare",
            description: "Configure a specialized capability",
            parameters: z.object({ target: z.string() }),
            inputSchema,
            async execute() {
              return { output: "configured" };
            },
          },
        ],
        { mode: "client", coreTools: new Set(), groups: [] },
      );
      const expectedLoadedTools: FunctionToolDefinition[] = [];
      if (query === "configure_rare") {
        expectedLoadedTools.push({
          kind: "function",
          name: "configure_rare",
          description: "Configure a specialized capability",
          inputSchema,
        });
      }
      const searchCall = makeAssistantMessage(
        [{ type: "tool_call", id: "call-search", name: "tool_search", input: { query } }],
        "tool_use",
      );
      const manager = new SessionManager({
        cwd: dir,
        paths: resolvePaths(dir),
        agent: new Agent(TEST_MODEL, [], tools, {
          llmMsgStreamFn: createMockStreamFn([searchCall, makeAssistant("Search complete")]),
        }),
      });
      await manager.create();
      const events = await runCollecting(manager, {
        role: "user",
        content: "Find a capability",
        timestamp: Date.now(),
      });
      await manager.waitForWrites();

      const persisted = await readSessionFile(manager.sessionPath!);
      const result = persisted.entries.find(
        (entry) => entry.type === "message" && entry.message.role === "tool_result",
      );
      expect(result).toMatchObject({ type: "message", message: { loadedTools: expectedLoadedTools } });
      expect(events.find((event) => event.type === "tool_end")).toMatchObject({ loadedTools: expectedLoadedTools });

      let resumedMessages: Message[] = [];
      const resumed = new SessionManager(
        makeManagerConfig(dir, (_model, context) => {
          resumedMessages = context.messages;
          return createProviderEventStream(makeAssistant("Resumed"));
        }),
      );
      expect(await resumed.resume({ sessionId: manager.sessionId })).toBe(true);
      await resumed.run({ role: "user", content: "Continue", timestamp: Date.now() });
      await resumed.waitForWrites();
      expect(resumedMessages.find((message) => message.role === "tool_result")).toMatchObject({
        toolName: "tool_search",
        loadedTools: expectedLoadedTools,
      });
    },
  );

  test("resume() waits for orphaned tool call repairs to reach disk", async () => {
    const dir = await setupDir();
    const saved = await createSessionFile(resolvePaths(dir).sessions, dir);
    await appendEntry(saved.path, {
      type: "message",
      id: "orphan",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: makeAssistantMessage([{ type: "tool_call", id: "orphan-call", name: "read", input: {} }], "tool_use"),
    });
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = SessionWriter.prototype.write;
    const delayed = spyOn(SessionWriter.prototype, "write").mockImplementation(async function (
      this: SessionWriter,
      entry: SessionEntry,
    ) {
      entered.resolve();
      await release.promise;
      await write.call(this, entry);
    });
    let resumed = false;
    const resume = mgr.resume({ sessionId: saved.header.id }).then((found) => {
      resumed = true;
      return found;
    });
    try {
      await entered.promise;
      // Drain ready promise continuations while the repair write remains explicitly blocked.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resumed).toBe(false);
      release.resolve();
      expect(await resume).toBe(true);
      // No explicit flush: a completed resume must make the repair safe for disk readers.
      const { entries } = await readSessionFile(saved.path);
      expect(entries).toHaveLength(2);
      expect(entries[1]).toMatchObject({
        type: "message",
        parentId: "orphan",
        message: { role: "tool_result", toolCallId: "orphan-call", output: "[Cancelled]" },
      });
    } finally {
      release.resolve();
      await resume;
      await mgr.waitForWrites();
      delayed.mockRestore();
    }
  });

  test("resume() returns false when no sessions exist", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    const resumed = await mgr.resume({ mostRecent: true });
    expect(resumed).toBe(false);
  });

  test("list() returns available sessions", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant()])));
    await mgr.create();

    // Run to create a persisted session
    await mgr.run({ role: "user", content: "test", timestamp: Date.now() });
    await mgr.waitForWrites();

    const sessions = await mgr.list();
    expect(sessions.length).toBeGreaterThanOrEqual(1);
  });

  test("appendModeChange() persists mode_change entry", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    await mgr.create();

    mgr.appendModeChange("plan", "cli");
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.find((entry) => entry.type === "mode_change")).toMatchObject({
      type: "mode_change",
      mode: "plan",
      changedBy: "cli",
    });
  });

  test("appendModeChange() defaults changedBy to 'command'", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    await mgr.create();

    mgr.appendModeChange("execute");
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.find((entry) => entry.type === "mode_change")).toMatchObject({
      type: "mode_change",
      mode: "execute",
      changedBy: "command",
    });
  });

  test("appendModelChange() persists model_change entry payload", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    await mgr.create();

    mgr.appendModelChange("openai", "gpt-5");
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    const modelEntry = entries.find((entry) => entry.type === "model_change");
    expect(modelEntry).toBeDefined();
    if (modelEntry && modelEntry.type === "model_change") {
      expect(modelEntry.provider).toBe("openai");
      expect(modelEntry.modelId).toBe("gpt-5");
    }
  });

  test("appendEffortChange() persists effort_change entry payload", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([])));
    await mgr.create();

    mgr.appendEffortChange("high", "command");
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    const effortEntry = entries.find((entry) => entry.type === "effort_change");
    expect(effortEntry).toBeDefined();
    if (effortEntry && effortEntry.type === "effort_change") {
      expect(effortEntry.effort).toBe("high");
      expect(effortEntry.changedBy).toBe("command");
    }
  });

  test("compactNow() below 50,000 tokens returns false without appending a compaction entry", async () => {
    const dir = await setupDir();
    let summaryCalls = 0;
    const mgr = new SessionManager(
      makeManagerConfig(dir, ((model, context, options) => {
        summaryCalls += 1;
        return createMockStreamFn([makeAssistant("hello")])(model, context, options);
      }) as StreamFunction),
    );
    await mgr.create();

    const result = await mgr.compactNow();
    expect(result.compacted).toBe(false);
    expect(result.entryCount).toBe(0);
    expect(result.tokensBefore).toBe(0);
    expect(result.tokensAfter).toBe(0);
    expect(summaryCalls).toBe(0);

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.some((entry) => entry.type === "compaction")).toBe(false);
  });

  test("compactNow() appends an entry only when an eligible result shrinks context", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager(
      makeManagerConfig(dir, createMockStreamFn([makeAssistant("hello"), makeAssistant("## Goal\ncompact")])),
    );
    await mgr.create();

    await mgr.run({
      role: "user",
      content: "x".repeat(COMPACTION_MIN_INPUT_TOKENS * 4),
      timestamp: Date.now(),
    });
    await mgr.waitForWrites();

    const result = await mgr.compactNow();
    expect(result.compacted).toBe(true);
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);

    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.some((entry) => entry.type === "compaction")).toBe(true);
  });

  test("compactNow() preserves eligible context when the summary does not shrink it", async () => {
    const dir = await setupDir();
    const largeContent = "x".repeat(COMPACTION_MIN_INPUT_TOKENS * 4);
    const mgr = new SessionManager(
      makeManagerConfig(
        dir,
        createMockStreamFn([makeAssistant("hello"), makeAssistant("s".repeat(largeContent.length + 4_000))]),
      ),
    );
    await mgr.create();
    await mgr.run({ role: "user", content: largeContent, timestamp: Date.now() });
    await mgr.waitForWrites();
    const contextBefore = mgr.getContext();
    const entryCountBefore = mgr.entryCount;

    const result = await mgr.compactNow();

    expect(result.compacted).toBe(false);
    expect(result.entryCount).toBe(entryCountBefore);
    expect(result.tokensAfter).toBe(result.tokensBefore);
    expect(mgr.getContext()).toEqual(contextBefore);
    const { entries } = await readSessionFile(mgr.sessionPath!);
    expect(entries.some((entry) => entry.type === "compaction")).toBe(false);
  });

  test("an oversized prompt stays intact on disk while the provider receives a preview", async () => {
    const dir = await setupDir();
    const original = "x".repeat(TEST_MODEL.contextWindow * 4);
    const requests: Message[][] = [];
    const mgr = new SessionManager(
      makeManagerConfig(dir, (_model, context) => {
        requests.push([...context.messages]);
        return createProviderEventStream(makeAssistant());
      }),
    );
    await mgr.create();
    await mgr.run({ role: "user", content: original, timestamp: Date.now() });
    await mgr.run({ role: "user", content: "continue", timestamp: Date.now() });
    await mgr.waitForWrites();

    const { entries } = await readSessionFile(mgr.sessionPath!);
    const stored = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
    expect(stored).toMatchObject({ message: { content: original } });
    expect(requests).toHaveLength(2);
    const preview = requests[0][0];
    if (preview.role !== "user" || typeof preview.content !== "string") throw new Error("expected text preview");
    expect(preview.content.length).toBeLessThan(original.length);
    expect(requests[1][0]).toEqual(preview);
    expect(requests[1].at(-1)).toMatchObject({ role: "user", content: "continue" });
  });

  test("resume restores the exact preview even when the full paste now fits and its blob was removed", async () => {
    const dir = await setupDir();
    const paths = resolvePaths(dir);
    const text = "paste".repeat(85_000);
    const requests: Message[][] = [];
    const stream: StreamFunction = (_model, context) => {
      requests.push([...context.messages]);
      return createProviderEventStream(makeAssistant());
    };
    const mgr = new SessionManager(makeManagerConfig(dir, stream));
    await mgr.create();
    await mgr.run({
      role: "user",
      content: [
        { type: "text", text },
        { type: "text", text: "inspect" },
      ],
      timestamp: 1,
    });
    await mgr.waitForWrites();

    const name = `${createHash("sha256").update(text).digest("hex")}.txt`;
    const blob = join(paths.sessions, "blobs", name);
    expect(await readFile(blob, "utf8")).toBe(text);
    const first = requests[0][0];
    expect(JSON.stringify(first)).toContain(name);
    await rm(blob);

    const config = makeManagerConfig(dir, stream);
    config.agent = new Agent({ ...TEST_MODEL, contextWindow: 500_000 }, [], [], { llmMsgStreamFn: stream });
    const resumed = new SessionManager(config);
    expect(await resumed.resume({ sessionId: mgr.sessionId })).toBe(true);
    await resumed.run({ role: "user", content: "continue", timestamp: 2 });
    await resumed.waitForWrites();
    expect(requests[1][0]).toEqual(first);
    expect(await readFile(blob, "utf8")).toBe(text);
    expect(resumed.getContext()[0]).toMatchObject({
      content: [
        { type: "text", text },
        { type: "text", text: "inspect" },
      ],
    });

    const another = new SessionManager(makeManagerConfig(dir, stream));
    await another.create();
    await another.run({ role: "user", content: text, timestamp: 3 });
    await another.waitForWrites();
    expect(JSON.stringify(requests[2][0])).toContain(name);
    expect((await readdir(join(paths.sessions, "blobs"))).filter((file) => file.endsWith(".txt"))).toEqual([name]);
    await deleteSession(paths.sessions, mgr.sessionId);
    const remaining = await readdir(join(paths.sessions, "blobs"));
    expect(remaining).not.toContain(`${mgr.sessionId}.previews.json`);
    expect(remaining).toContain(`${another.sessionId}.previews.json`);
    expect(await readFile(blob, "utf8")).toBe(text);
  });

  test("replays previews of pending steering and hook input without altering the preceding prompt", async () => {
    const dir = await setupDir();
    const requests: Message[][] = [];
    const stream: StreamFunction = (_model, context) => {
      requests.push([...context.messages]);
      return createProviderEventStream(makeAssistant());
    };
    const config = makeManagerConfig(dir, stream);
    const steering = "s".repeat(410_000);
    const injection = "h".repeat(410_000);
    config.agent = new Agent(TEST_MODEL, [], [], {
      llmMsgStreamFn: stream,
      loopHooks: [{ id: "context", beforeTurn: () => [{ source: "context", content: injection }] }],
    });
    const mgr = new SessionManager(config);
    await mgr.create();
    mgr.steer(steering);
    await mgr.run({ role: "user", content: "start", timestamp: 1 });
    await mgr.waitForWrites();
    const initial = requests[0].slice(0, 3);
    expect(initial[0]).toMatchObject({ content: "start" });
    expect(JSON.stringify(initial[1])).toContain(createHash("sha256").update(steering).digest("hex"));
    expect(JSON.stringify(initial[2])).toContain(createHash("sha256").update(injection).digest("hex"));

    const resumed = new SessionManager(makeManagerConfig(dir, stream));
    await resumed.resume({ sessionId: mgr.sessionId });
    await resumed.run({ role: "user", content: "continue", timestamp: 2 });
    await resumed.waitForWrites();
    expect(requests[1].slice(0, 3)).toEqual(initial);
  });

  test("auto-compaction persists the compaction entry before the fresh user message", async () => {
    const dir = await setupDir();
    const fresh = { role: "user" as const, content: "fresh request", timestamp: Date.now() };
    const compactionInputs: Message[][] = [];
    const agent = new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
      effort: "medium",
      llmMsgStreamFn: createMockStreamFn([makeAssistant("first response"), makeAssistant("second response")]),
      llmCompactionFn: async (input) => {
        compactionInputs.push(input.messages);
        return {
          status: "ok",
          summary: "compacted",
          compactionSummary: { type: "compaction", encrypted_content: "opaque" },
        };
      },
      compaction: { reservePercent: 20 },
    });
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent,
      compaction: { enabled: true, reservePercent: 20 },
    });
    await mgr.create();

    // Cross the 80% compaction threshold without exceeding the first request's input budget.
    const firstTokens = Math.floor(TEST_MODEL.contextWindow * 0.9);
    await mgr.run({ role: "user", content: "x".repeat(firstTokens * 4), timestamp: Date.now() });
    await mgr.run(fresh);
    await mgr.waitForWrites();

    expect(compactionInputs).toHaveLength(1);
    expect(compactionInputs[0]).not.toContainEqual(fresh);
    const { entries } = await readSessionFile(mgr.sessionPath!);
    const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
    const freshIndex = entries.findIndex(
      (entry) => entry.type === "message" && entry.message.role === "user" && entry.message.content === fresh.content,
    );
    expect(compactionIndex).toBeGreaterThan(-1);
    expect(freshIndex).toBe(compactionIndex + 1);
    expect(entries[freshIndex]?.parentId).toBe(entries[compactionIndex]?.id);
    expect(entries[compactionIndex]).not.toHaveProperty("recentUserMessages");
  });

  test("aborted signal settles run() and runs the Stop lifecycle", async () => {
    const dir = await setupDir();
    const controller = new AbortController();
    let stopCalls = 0;
    controller.abort();

    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [], {
        effort: "medium",
        llmMsgStreamFn: createMockStreamFn([makeAssistant("should not run")]),
      }),
      onStop: async () => {
        stopCalls += 1;
      },
    });
    await mgr.create();

    // Keep pending queue non-empty: this used to trigger re-entry with an already-aborted signal.
    mgr.steer("queued while aborting");

    // run() should throw (aborted), not hang
    await expect(
      mgr.run({ role: "user", content: "hi", timestamp: Date.now() }, { signal: controller.signal }),
    ).rejects.toThrow("Aborted");

    const settled = await Promise.race([
      mgr.waitForWrites().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200)),
    ]);

    expect(settled).toBe(true);
    expect(stopCalls).toBe(1);
  });

  test("runWithOutcome() reports an external abort as interrupted", async () => {
    const dir = await setupDir();
    const controller = new AbortController();
    controller.abort();
    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([makeAssistant("unused")])));
    await mgr.create();

    const outcome = await mgr.runWithOutcome(
      { role: "user", content: "hi", timestamp: Date.now() },
      { signal: controller.signal },
    );

    expect(outcome).toEqual({ status: "interrupted" });
  });

  test("tool-requested abort reports interrupted while run() remains compatible", async () => {
    const dir = await setupDir();
    let stopCalls = 0;
    const abortTool: Tool = {
      name: "stop_work",
      description: "Stop the current outer run",
      parameters: z.object({}),
      async execute() {
        return { output: "stopped", abortRequested: true };
      },
    };
    const toolCall = makeAssistantMessage(
      [{ type: "tool_call", id: "stop-1", name: "stop_work", input: {} }],
      "tool_use",
    );
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      agent: new Agent(TEST_MODEL, [{ label: "test", content: "test" }], [abortTool], {
        effort: "medium",
        llmMsgStreamFn: createMockStreamFn([toolCall, toolCall]),
      }),
      onStop: async () => {
        stopCalls += 1;
      },
    });
    await mgr.create();

    const outcome = await mgr.runWithOutcome({ role: "user", content: "stop", timestamp: Date.now() });
    expect(outcome).toEqual({ status: "interrupted" });
    await expect(mgr.run({ role: "user", content: "stop again", timestamp: Date.now() })).resolves.toBeUndefined();
    await mgr.waitForWrites();
    expect(stopCalls).toBe(2);
  });

  test("Stop lifecycle exceptions still reject runWithOutcome() and run()", async () => {
    const dir = await setupDir();
    const mgr = new SessionManager({
      ...makeManagerConfig(dir, createMockStreamFn([makeAssistant("first"), makeAssistant("second")])),
      onStop: async () => {
        throw new Error("stop hook failed");
      },
    });
    await mgr.create();

    await expect(mgr.runWithOutcome({ role: "user", content: "first", timestamp: Date.now() })).rejects.toThrow(
      "stop hook failed",
    );
    await expect(mgr.run({ role: "user", content: "second", timestamp: Date.now() })).rejects.toThrow(
      "stop hook failed",
    );
  });

  test("unexpected turn errors do not run the Stop lifecycle", async () => {
    const dir = await setupDir();
    const controller = new AbortController();
    let stopCalls = 0;
    const mgr = new SessionManager({
      ...makeManagerConfig(dir, () => createProviderEventStream(new Error("provider failed"))),
      onStop: async () => {
        stopCalls += 1;
      },
    });
    await mgr.create();

    await mgr.run(
      { role: "user", content: "trigger provider failure", timestamp: Date.now() },
      { signal: controller.signal },
    );

    expect(stopCalls).toBe(0);
  });

  test("run() compacts between tool turn and next LLM call (proactive via Agent)", async () => {
    const dir = await setupDir();
    const compactingTool: Tool = {
      name: "inflate",
      description: "Inflate context",
      parameters: z.object({}),
      async execute() {
        return {
          output: `tool-result-${"x".repeat(COMPACTION_MIN_INPUT_TOKENS * 4)}`,
          maxOutputBytes: COMPACTION_MIN_INPUT_TOKENS * 5,
        };
      },
    };

    let providerCallCount = 0;
    const providerContexts: Message[][] = [];
    const mgr = new SessionManager({
      cwd: dir,
      paths: resolvePaths(dir),
      compaction: { enabled: true, reservePercent: 20 },
      agent: new Agent(
        { ...TEST_MODEL, contextWindow: 60_000 },
        [{ label: "test", content: "test" }],
        [compactingTool],
        {
          effort: "medium",
          llmMsgStreamFn: ((_model, context, _options) => {
            if (context.systemPrompt.some((section) => section.label === "test")) {
              providerContexts.push([...context.messages]);
            }
            if (providerCallCount++ === 0) {
              return createProviderEventStream(
                makeAssistantMessage([{ type: "tool_call", id: "tc_1", name: "inflate", input: {} }], "tool_use"),
              );
            }
            return createProviderEventStream(makeAssistant("after compaction"));
          }) as StreamFunction,
        },
      ),
    });
    await mgr.create();

    const events: AgentEvent[] = [];
    const unsub = mgr.subscribe((e) => events.push(e));
    await mgr.run({ role: "user", content: "start compacting", timestamp: Date.now() });
    await mgr.waitForWrites();
    unsub();

    const compactionStartIndex = events.findIndex((event) => event.type === "compaction_start");
    const firstTurnEndIndex = events.findIndex((event) => event.type === "turn_end");
    expect(compactionStartIndex).toBeGreaterThan(firstTurnEndIndex);

    const result = mgr.getContext();
    const summaryIndex = result.findIndex(
      (msg) =>
        msg.role === "user" &&
        typeof msg.content === "string" &&
        msg.content.includes("Another language model started to solve this problem"),
    );
    expect(providerContexts).toHaveLength(2);
    expect(providerContexts[0].some((msg) => msg.role === "tool_result")).toBe(false);
    expect(providerContexts[1].some((msg) => msg.role === "tool_result")).toBe(false);
    expect(
      providerContexts[1].some(
        (msg) =>
          msg.role === "user" &&
          typeof msg.content === "string" &&
          msg.content.includes("Another language model started to solve this problem"),
      ),
    ).toBe(true);
    expect(events.some((event) => event.type === "tool_end")).toBe(true);
    expect(summaryIndex).toBeGreaterThan(-1);
  });

  test("logs usage prefix compare on second turn when cacheReadTokens is zero", async () => {
    const dir = await setupDir();
    const logs: LogRecord[] = [];
    setDefaultLogSink((record) => logs.push(record));

    const response1 = makeAssistantMessage([{ type: "text", text: "turn one" }]);
    response1.usage.cacheReadTokens = 5000;

    const response2 = makeAssistantMessage([{ type: "text", text: "turn two" }]);
    response2.usage.cacheReadTokens = 0;

    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([response1, response2])));
    await mgr.create();

    await mgr.run({ role: "user", content: "first", timestamp: Date.now() });
    await mgr.run({ role: "user", content: "second", timestamp: Date.now() });
    await mgr.waitForWrites();

    const prefixLogs = logs.filter((record) => record.event === "usage_prefix_compare");

    expect(prefixLogs).toHaveLength(2);
    expect(prefixLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "warn",
          scope: "runtime.session.cache",
          sessionId: mgr.sessionId,
          fields: expect.objectContaining({ reason: "turn_ge_2_cache_read_zero", turn: 2, currCacheRead: 0 }),
        }),
        expect.objectContaining({
          sessionId: mgr.sessionId,
          fields: expect.objectContaining({ reason: "cache_read_decreased", turn: 2, currCacheRead: 0 }),
        }),
      ]),
    );
  });

  test("does not log usage prefix compare when cacheReadTokens stays zero", async () => {
    const dir = await setupDir();
    const logs: LogRecord[] = [];
    setDefaultLogSink((record) => logs.push(record));

    const response1 = makeAssistantMessage([{ type: "text", text: "turn one" }]);
    response1.usage.cacheReadTokens = 0;

    const response2 = makeAssistantMessage([{ type: "text", text: "turn two" }]);
    response2.usage.cacheReadTokens = 0;

    const mgr = new SessionManager(makeManagerConfig(dir, createMockStreamFn([response1, response2])));
    await mgr.create();

    await mgr.run({ role: "user", content: "first", timestamp: Date.now() });
    await mgr.run({ role: "user", content: "second", timestamp: Date.now() });
    await mgr.waitForWrites();

    expect(logs.filter((record) => record.event === "usage_prefix_compare")).toHaveLength(0);
  });
});
