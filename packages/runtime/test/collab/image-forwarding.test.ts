// @summary Tests for forwarding the parent's latest user message and images into spawned and steered children
import { describe, expect, it } from "bun:test";
import type { ContentBlock, LocalImageBlock, Message, UserMessage } from "@diligent/core/message-contract";
import type { Tool } from "@diligent/core/tool-contract";
import type { RuntimeAgent } from "@diligent/runtime/agent/runtime-agent";
import { AgentRegistry, type CollabToolDeps } from "@diligent/runtime/collab";
import type { SessionManagerConfig } from "@diligent/runtime/session";
import type { AgentEvent } from "../../src/agent-event";
import type { SessionManager } from "../../src/session/manager";
import { makeAssistant, makeCollabDeps, makeDeferredSessionManagerFactory } from "../helpers/collab";

const CONTEXT_LABEL =
  "Forwarded from the parent session's latest user message (reference context only; the parent brief below defines your task):";
const CONTEXT_STEERING_LABEL =
  "Forwarded from the parent session's latest user message (reference context only; the parent steering message below defines your task):";
const BRIEF_LABEL = "Parent spawn brief (defines your task):";
const STEERING_LABEL = "Parent steering message (defines your task):";

const SCREENSHOT: LocalImageBlock = {
  type: "local_image",
  path: ".diligent/images/thread-1/screenshot.png",
  mediaType: "image/png",
  fileName: "screenshot.png",
};

const ANNOTATION: LocalImageBlock = {
  type: "local_image",
  path: ".diligent/images/thread-1/annotation.png",
  mediaType: "image/png",
  fileName: "annotation.png",
};

function makeTool(name: string): Tool {
  return {
    name,
    description: name,
    parameters: { safeParse: (value: unknown) => ({ success: true, data: value }) } as never,
    execute: async () => ({ output: name }),
  } as Tool;
}

interface CaptureFactoryOptions {
  buildAgent?: boolean;
  getContext?: (sessionId: string) => Message[];
}

function makeCapturingSessionManagerFactory(options: CaptureFactoryOptions = {}) {
  let counter = 0;
  const runs: Array<{ sessionId: string; message: Message }> = [];
  const steers: Array<{ sessionId: string; message: Message | string }> = [];
  const agents: Array<{ sessionId: string; agent: RuntimeAgent }> = [];

  const factory: NonNullable<CollabToolDeps["sessionManagerFactory"]> = (config: SessionManagerConfig) => {
    const sessionId = config.sessionId ?? `capture-session-${++counter}`;
    const listeners = new Set<(event: AgentEvent) => void>();

    return {
      entries: [],
      leafId: null,
      create: async () => {},
      resume: async () => true,
      list: async () => [],
      getContext: () => options.getContext?.(sessionId) ?? [],
      subscribe: (fn: (event: AgentEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      run: async (userMessage: Message) => {
        runs.push({ sessionId, message: userMessage });
        if (options.buildAgent) {
          const agent = await config.agent();
          agents.push({ sessionId, agent: agent as RuntimeAgent });
        }
        const emit = (event: AgentEvent) => {
          for (const fn of [...listeners]) fn(event);
        };
        await new Promise<void>((resolve) => {
          queueMicrotask(() => {
            const assistant = makeAssistant("child done");
            emit({ type: "agent_start" });
            emit({ type: "message_start", itemId: `${sessionId}-item`, message: assistant });
            emit({ type: "message_end", itemId: `${sessionId}-item`, message: assistant });
            emit({ type: "agent_end", messages: [] });
            resolve();
          });
        });
      },
      waitForWrites: async () => {},
      steer: (message: Message | string) => {
        steers.push({ sessionId, message });
      },
      hasPendingMessages: () => false,
      popPendingMessages: () => null,
      appendModeChange: () => {},
      get sessionPath() {
        return null;
      },
      get sessionId() {
        return sessionId;
      },
      get entryCount() {
        return 0;
      },
    } as unknown as SessionManager;
  };

  return { factory, runs, steers, agents };
}

function asContentArray(message: Message): ContentBlock[] {
  expect(message.role).toBe("user");
  if (message.role !== "user" || typeof message.content === "string") {
    throw new Error("Expected user message content blocks");
  }
  return message.content;
}

describe("parent user context forwarding", () => {
  it("forwards the parent's latest user text and local images before a labeled spawn brief", async () => {
    const parentMessage: UserMessage = {
      role: "user",
      content: [{ type: "text", text: "Inspect this screenshot and fix the layout." }, SCREENSHOT],
      timestamp: 1_000,
    };
    const capture = makeCapturingSessionManagerFactory();
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentUserMessage: () => parentMessage,
        sessionManagerFactory: capture.factory,
      }),
    );

    const child = registry.spawn({ prompt: "Fix the header layout", description: "", agentType: "general" });
    await registry.wait([child.threadId], 5_000);

    const content = asContentArray(capture.runs[0]!.message);
    expect(content).toEqual([
      { type: "text", text: CONTEXT_LABEL },
      { type: "text", text: "Inspect this screenshot and fix the layout." },
      SCREENSHOT,
      { type: "text", text: `${BRIEF_LABEL}\n\nFix the header layout` },
    ]);
    expect(content[0]).toEqual({ type: "text", text: expect.stringContaining("reference context only") });
    expect(content.some((block) => block.type === "image")).toBe(false);
  });

  it("forwards a text-only parent message without adding image blocks", async () => {
    const parentMessage: UserMessage = {
      role: "user",
      content: "Focus on keyboard navigation.",
      timestamp: 1_001,
    };
    const capture = makeCapturingSessionManagerFactory();
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentUserMessage: () => parentMessage,
        sessionManagerFactory: capture.factory,
      }),
    );

    const child = registry.spawn({ prompt: "Check focus order", description: "", agentType: "general" });
    await registry.wait([child.threadId], 5_000);

    const content = asContentArray(capture.runs[0]!.message);
    expect(content).toEqual([
      { type: "text", text: CONTEXT_LABEL },
      { type: "text", text: "Focus on keyboard navigation." },
      { type: "text", text: `${BRIEF_LABEL}\n\nCheck focus order` },
    ]);
    expect(content.some((block) => block.type === "local_image" || block.type === "image")).toBe(false);
  });

  it("falls back to the brief alone when there is no parent user message or it has no blocks", async () => {
    const getters: Array<CollabToolDeps["getParentUserMessage"]> = [
      undefined,
      () => undefined,
      () => ({ role: "user", content: [], timestamp: 1 }),
      () => ({ role: "user", content: "", timestamp: 2 }),
    ];

    for (const getParentUserMessage of getters) {
      const capture = makeCapturingSessionManagerFactory();
      const registry = new AgentRegistry(
        makeCollabDeps({
          ...(getParentUserMessage ? { getParentUserMessage } : {}),
          sessionManagerFactory: capture.factory,
        }),
      );

      const child = registry.spawn({ prompt: "Do the thing", description: "", agentType: "general" });
      await registry.wait([child.threadId], 5_000);

      expect(capture.runs[0]!.message.content).toBe("Do the thing");
    }
  });

  it("forwards the current parent user message when resuming a child", async () => {
    let parentMessage: UserMessage = { role: "user", content: "First request", timestamp: 100 };
    const capture = makeCapturingSessionManagerFactory();
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentUserMessage: () => parentMessage,
        sessionManagerFactory: capture.factory,
      }),
    );

    const first = registry.spawn({ prompt: "Start", description: "", agentType: "general" });
    await registry.wait([first.threadId], 5_000);
    expect(asContentArray(capture.runs[0]!.message)).toEqual([
      { type: "text", text: CONTEXT_LABEL },
      { type: "text", text: "First request" },
      { type: "text", text: `${BRIEF_LABEL}\n\nStart` },
    ]);

    parentMessage = {
      role: "user",
      content: [{ type: "text", text: "Second request" }, ANNOTATION],
      timestamp: 200,
    };
    const resumed = registry.spawn({
      prompt: "Continue from here",
      description: "",
      agentType: "general",
      resumeId: first.threadId,
    });
    await registry.wait([resumed.threadId], 5_000);

    expect(capture.runs).toHaveLength(2);
    expect(asContentArray(capture.runs[1]!.message)).toEqual([
      { type: "text", text: CONTEXT_LABEL },
      { type: "text", text: "Second request" },
      ANNOTATION,
      { type: "text", text: `${BRIEF_LABEL}\n\nContinue from here` },
    ]);
  });

  it("attaches a new parent message's text and images once on send_input and keeps steering distinct", async () => {
    let parentMessage: UserMessage = {
      role: "user",
      content: [{ type: "text", text: "Initial request" }, SCREENSHOT],
      timestamp: 100,
    };
    const deferred = makeDeferredSessionManagerFactory();
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentUserMessage: () => parentMessage,
        sessionManagerFactory: deferred.factory,
      }),
    );
    const child = registry.spawn({ prompt: "Inspect the page", description: "", agentType: "general" });
    await deferred.controls[0]!.started;

    parentMessage = {
      role: "user",
      content: [{ type: "text", text: "Use this new annotation." }, ANNOTATION],
      timestamp: 200,
    };
    await registry.sendInput(child.threadId, "Check the highlighted area");
    await registry.sendInput(child.threadId, "Then summarize findings");

    const steering = deferred.controls[0]!.steering;
    expect(steering).toHaveLength(2);

    const first = steering[0]!.message;
    expect(typeof first).not.toBe("string");
    if (typeof first === "string") throw new Error("Expected structured steering message");
    expect(asContentArray(first)).toEqual([
      { type: "text", text: CONTEXT_STEERING_LABEL },
      { type: "text", text: "Use this new annotation." },
      ANNOTATION,
      { type: "text", text: STEERING_LABEL },
      { type: "text", text: "Check the highlighted area" },
    ]);

    expect(steering[1]!.message).toBe("Then summarize findings");
    deferred.controls[0]!.complete("done");
  });

  it("forwards the direct parent child-session's latest user message to nested children", async () => {
    const rootParentMessage: UserMessage = {
      role: "user",
      content: [{ type: "text", text: "Root user request" }],
      timestamp: 100,
    };
    const contexts = new Map<string, Message[]>();
    const capture = makeCapturingSessionManagerFactory({
      buildAgent: true,
      getContext: (sessionId) => contexts.get(sessionId) ?? [],
    });
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentUserMessage: () => rootParentMessage,
        parentTools: [
          makeTool("read"),
          makeTool("spawn_agent"),
          makeTool("wait"),
          makeTool("send_input"),
          makeTool("close_agent"),
        ],
        sessionManagerFactory: capture.factory,
        codeMode: "off",
      }),
    );

    const child = registry.spawn({
      prompt: "Child brief",
      description: "",
      agentType: "general",
      allowNestedAgents: true,
    });
    await registry.wait([child.threadId], 5_000);

    const childRun = capture.runs[0]!;
    const childAgent = capture.agents[0]!.agent;
    expect(childAgent.registry).toBeDefined();

    const childSessionLatest: UserMessage = {
      role: "user",
      content: [{ type: "text", text: "Child session latest request" }, ANNOTATION],
      timestamp: 300,
    };
    contexts.set(childRun.sessionId, [childSessionLatest]);

    const grandchild = childAgent.registry!.spawn({
      prompt: "Grandchild brief",
      description: "",
      agentType: "general",
    });
    await childAgent.registry!.wait([grandchild.threadId], 5_000);

    const grandchildRun = capture.runs.find((run) => run.sessionId === grandchild.threadId);
    expect(grandchildRun).toBeDefined();
    const content = asContentArray(grandchildRun!.message);
    expect(content).toEqual([
      { type: "text", text: CONTEXT_LABEL },
      { type: "text", text: "Child session latest request" },
      ANNOTATION,
      { type: "text", text: `${BRIEF_LABEL}\n\nGrandchild brief` },
    ]);
    expect(JSON.stringify(content)).not.toContain("Root user request");
  });
});
