// @summary Tests for AgentRegistry: spawn, maxAgents, status tracking, shutdownAll
import { describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalImageLoader } from "@diligent/core/image-contract";
import { resolveModel, resolveModelForClass } from "@diligent/core/model-registry";
import type { StreamFunction } from "@diligent/core/provider-contract";
import type { Tool, ToolOutputFileStore } from "@diligent/core/tool-contract";
import type { RuntimeAgent } from "@diligent/runtime/agent/runtime-agent";
import { AgentRegistry, isFinal } from "@diligent/runtime/collab";
import { ensureDiligentDir } from "@diligent/runtime/infrastructure";
import type { SessionManagerConfig } from "@diligent/runtime/session";
import { z } from "zod";
import { getBuiltinAgentDefinitions } from "../../src/agent/agent-types";
import { resolveAgentDefinition, resolveAvailableAgentDefinitions } from "../../src/agent/resolved-agent";
import type { AgentEvent } from "../../src/agent-event";
import { resolveChildToolAccess } from "../../src/collab/registry";
import { type ChildForkableTool, FORK_TOOL_FOR_CHILD } from "../../src/tools/child-fork";
import {
  makeAssistant,
  makeCollabDeps,
  makeDeferredSessionManagerFactory,
  makeMockSessionManagerFactory,
  makeStreamFn,
} from "../helpers/collab";

function makeTool(name: string): Tool {
  return {
    name,
    description: name,
    parameters: { safeParse: (value: unknown) => ({ success: true, data: value }) } as never,
    execute: async () => ({ output: name }),
  } as Tool;
}

function makeInspectingSessionManagerFactory(observer: (agent: RuntimeAgent) => void) {
  let counter = 0;
  return (config: SessionManagerConfig) => {
    const sessionId = `inspect-session-${++counter}`;
    const listeners = new Set<(event: AgentEvent) => void>();
    return {
      entries: [],
      leafId: null,
      create: async () => {},
      resume: async () => false,
      list: async () => [],
      getContext: () => [],
      subscribe: (fn: (event: AgentEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      run: async () => {
        const agent = (await config.agent()) as RuntimeAgent;
        observer(agent);
        const assistant = makeAssistant("inspected");
        for (const fn of listeners) {
          fn({ type: "agent_start" });
          fn({ type: "message_start", itemId: "inspect-item", message: assistant });
          fn({ type: "message_end", itemId: "inspect-item", message: assistant });
          fn({ type: "agent_end", messages: [] });
        }
      },
      waitForWrites: async () => {},
      steer: () => {},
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
    } as never;
  };
}

describe("AgentRegistry", () => {
  it("uses refreshed shared instructions and mode for new children on the same registry", async () => {
    const observed: string[] = [];
    const deps = makeCollabDeps({
      mode: "default",
      parentSystemPrompt: [{ label: "instructions", content: "Obsolete rule" }],
      parentTools: [makeTool("external_mutation")],
      sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
        observed.push(agent.systemPrompt.map((section) => section.content).join("\n"));
      }),
    });
    const registry = new AgentRegistry(deps);
    for (const mode of ["plan", "execute"] as const) {
      registry.updateDeps({
        ...deps,
        mode,
        parentSystemPrompt: [{ label: "instructions", content: `Current ${mode} rule` }],
      });
      const child = registry.spawn({ prompt: "Inspect", description: "Inspection", agentType: "general" });
      await registry.wait([child.threadId], 5000);
    }
    expect(observed[0]).toContain("Current plan rule");
    expect(observed[0]).toContain("Plan Mode");
    expect(observed[1]).toContain("Current execute rule");
    expect(observed[1]).toContain("Execute Mode");
    expect(observed[1]).not.toContain("Plan Mode");
    expect(observed.join("\n")).not.toContain("Obsolete rule");
  });
  it("passes shared instructions and plan constraints to a child without parent-only context", async () => {
    let inspected: RuntimeAgent | undefined;
    const shared = {
      label: "instructions",
      tag: "user_instructions",
      tagAttributes: { path: "/repo/AGENTS.md" },
      content: "Keep project records neutral.",
    };
    const registry = new AgentRegistry(
      makeCollabDeps({
        mode: "plan",
        parentSystemPrompt: [
          { label: "base", content: "Common execution boundaries" },
          shared,
          { label: "goal", content: "Parent-only goal controls" },
          { label: "mode", content: "Parent-only final plan format" },
          { label: "skills", content: "Call skill to load a workflow" },
          { label: "skill_usage_guardrail", content: "Load SKILL.md only through skill" },
        ],
        parentTools: [makeTool("read"), makeTool("external_mutation")],
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          inspected = agent;
        }),
      }),
    );
    const child = registry.spawn({
      prompt: "Inspect the requested area",
      description: "Inspection",
      agentType: "general",
    });
    await registry.wait([child.threadId], 5000);
    expect(inspected?.systemPrompt).toContainEqual(shared);
    expect(inspected?.systemPrompt).toContainEqual({ label: "base", content: "Common execution boundaries" });
    const content = inspected?.systemPrompt.map((section) => section.content).join("\n") ?? "";
    expect(content).toContain("Plan Mode");
    expect(content).toContain("external tools");
    expect(content).not.toContain("Parent-only");
    expect(inspected?.tools.some((tool) => tool.name === "external_mutation")).toBe(true);
    expect(inspected?.systemPrompt.some((section) => ["skills", "skill_usage_guardrail"].includes(section.label))).toBe(
      false,
    );
  });

  it("passes observation scope and user identity to a child session", () => {
    let config: SessionManagerConfig | undefined;
    const runObserved: NonNullable<SessionManagerConfig["runObserved"]> = (_context, run) => run();
    const mockFactory = makeMockSessionManagerFactory(makeAssistant("ok"));
    const registry = new AgentRegistry(
      makeCollabDeps({
        userId: "user-1",
        runObserved,
        sessionManagerFactory: (value) => {
          config = value;
          return mockFactory!(value);
        },
      }),
    );
    registry.spawn({ prompt: "inspect", description: "test", agentType: "general" });
    expect(config?.runObserved).toBe(runObserved);
    expect(config?.getUserId?.()).toBe("user-1");
  });
  it("retains captured goal usage ownership after the parent's run scope changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-child-usage-"));
    try {
      const samples: unknown[] = [];
      const live = new Set<string>();
      let scope: import("../../src/goals/controller").GoalWorkScope | undefined = {
        identity: { goalId: "goal", epoch: 1, outerRunId: "outer" },
        signal: new AbortController().signal,
        startedAt: 0,
        recordUsage: (sample) => {
          samples.push(sample);
        },
        childStarted: (id) => {
          live.add(id);
        },
        childFinished: (id) => {
          live.delete(id);
        },
      };
      const registry = new AgentRegistry(
        makeCollabDeps({
          cwd: root,
          paths: await ensureDiligentDir(root),
          streamFn: makeStreamFn([makeAssistant("child")]),
          getGoalScope: () => scope,
        }),
      );
      const originalScope = scope;
      const child = registry.spawn({ prompt: "Inspect", description: "Inspection" });
      expect(live.has(child.threadId)).toBe(true);
      scope = undefined;
      await registry.wait([child.threadId], 1000);
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({ sessionId: child.threadId, inputTokens: 10, outputTokens: 5 });
      expect(live.size).toBe(0);
      scope = originalScope;
      const resumed = registry.spawn({
        prompt: "Inspect again",
        description: "Resumed inspection",
        resumeId: child.threadId,
      });
      await registry.wait([resumed.threadId], 1000);
      expect(samples).toHaveLength(2);
      const executions = samples as Array<{ executionId?: string }>;
      expect(executions[0].executionId).toBeDefined();
      expect(executions[1].executionId).not.toBe(executions[0].executionId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("never inherits root goal closures even when nesting and allow-lists request them", () => {
    const definition = resolveAvailableAgentDefinitions(getBuiltinAgentDefinitions(), [])[0]!;
    const result = resolveChildToolAccess(
      [
        makeTool("create_goal"),
        makeTool("get_goal"),
        makeTool("update_goal"),
        makeTool("read"),
        makeTool("spawn_agent"),
      ],
      {
        allowNestedAgents: true,
        allowedTools: ["create_goal", "get_goal", "update_goal", "read", "spawn_agent"],
      },
      { ...definition, readonly: false },
    );
    expect(result.childTools.map((tool) => tool.name)).toEqual(["read"]);
    expect(result.allowedChildToolNames.has("create_goal")).toBe(false);
    expect(result.allowedChildToolNames.has("get_goal")).toBe(false);
    expect(result.allowedChildToolNames.has("update_goal")).toBe(false);
  });
  it("uses lifecycle-only Stop semantics for child agents", async () => {
    const root = await mkdtemp(join(tmpdir(), "diligent-child-stop-lifecycle-"));
    try {
      const paths = await ensureDiligentDir(root);
      let providerCalls = 0;
      let stopCalls = 0;
      let stopInfo: Record<string, unknown> | undefined;
      const baseStream = makeStreamFn([makeAssistant("first"), makeAssistant("legacy rerun")]);
      const streamFn: StreamFunction = (model, context, options) => {
        providerCalls += 1;
        return baseStream(model, context, options);
      };
      const registry = new AgentRegistry(
        makeCollabDeps({
          cwd: root,
          paths,
          streamFn,
          onChildStop: (async (info: Record<string, unknown>) => {
            stopCalls += 1;
            stopInfo = info;
            if (stopCalls === 1) {
              return {
                continueWith: {
                  role: "user",
                  content: "legacy child Stop feedback must be ignored",
                  timestamp: Date.now(),
                },
              };
            }
            return undefined;
          }) as never,
        }),
      );

      const { threadId } = registry.spawn({ prompt: "child task", description: "", agentType: "general" });
      const result = await registry.wait([threadId], 5_000);

      expect(result.status[threadId]?.kind).toBe("completed");
      expect(providerCalls).toBe(1);
      expect(stopCalls).toBe(1);
      expect(stopInfo).not.toHaveProperty("isRerun");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an unavailable agent type instead of falling back to general", () => {
    const registry = new AgentRegistry(makeCollabDeps());
    expect(() => registry.spawn({ prompt: "task", description: "", agentType: "experiment-disabled-agent" })).toThrow(
      /Unknown or unavailable agent type/,
    );
  });

  it("spawn returns threadId and nickname immediately", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    const { threadId, nickname } = registry.spawn({
      prompt: "do something",
      description: "test agent",
      agentType: "general",
    });
    expect(typeof threadId).toBe("string");
    expect(threadId.length).toBeGreaterThan(0);
    expect(typeof nickname).toBe("string");
    expect(nickname.length).toBeGreaterThan(0);
  });

  it("spawn starts agent as pending/running, not completed", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    const { threadId } = registry.spawn({
      prompt: "slow task",
      description: "slow",
      agentType: "general",
    });
    const status = registry.getStatus(threadId);
    // Status may be pending or running immediately after spawn
    expect(status.kind === "pending" || status.kind === "running").toBe(true);
  });

  it("includes cwd in child agent system prompt", async () => {
    let inspectedAgent: RuntimeAgent | undefined;
    const registry = new AgentRegistry(
      makeCollabDeps({
        cwd: "/Users/devbv/git/diligent",
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          inspectedAgent = agent;
        }),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "inspect", description: "inspect", agentType: "explore" });
    await registry.wait([threadId], 5000);

    expect(inspectedAgent?.systemPrompt).toContainEqual({
      label: "runtime_context",
      content: "Current working directory: /Users/devbv/git/diligent",
    });
  });

  it.each([undefined, "only"] as const)(
    "applies code mode %s to child agents with their own exec session",
    async (codeMode) => {
      let inspectedAgent: RuntimeAgent | undefined;
      const registry = new AgentRegistry(
        makeCollabDeps({
          // Code mode renders input schemas into the exec description, so these tools need real Zod parameters.
          parentTools: ["read", "plan", "rare_lookup", "create_goal"].map((name) => ({
            ...makeTool(name),
            parameters: z.object({}),
          })),
          toolSearchPolicy: { mode: "client", coreTools: new Set(["read", "plan"]), groups: [] },
          codeMode,
          sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
            inspectedAgent = agent;
          }),
        }),
      );

      const { threadId } = registry.spawn({ prompt: "inspect", description: "inspect", agentType: "general" });
      await registry.wait([threadId], 5000);

      const names = ["plan", "exec", "exec_wait", "rare_lookup"];
      if (codeMode !== "only") names.unshift("read");
      expect(inspectedAgent?.tools.map((tool) => tool.name)).toEqual(names);
      expect(inspectedAgent?.tools.find((tool) => tool.name === "rare_lookup")?.exposure).toBe("deferred");
      const result = await inspectedAgent!.tools
        .find((tool) => tool.name === "exec")!
        .execute(
          { code: "text(await tools.read({}));" },
          { toolCallId: "test-exec", signal: new AbortController().signal, abort: () => {} },
        );
      expect(result.output).toBe("Script completed\nread");
    },
  );

  it("propagates the injected output store through child and nested-child assembly", async () => {
    const outputStore: ToolOutputFileStore = { save: async () => "/tmp/eval-output.txt" };
    let inspectedAgent: RuntimeAgent | undefined;
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("spawn_agent"), makeTool("wait")],
        toolOutputStore: outputStore,
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          inspectedAgent = agent;
        }),
      }),
    );

    const { threadId } = registry.spawn({
      prompt: "inspect",
      description: "inspect",
      agentType: "general",
      allowNestedAgents: true,
    });
    await registry.wait([threadId], 5000);

    expect((inspectedAgent as unknown as { toolOutputStore?: ToolOutputFileStore }).toolOutputStore).toBe(outputStore);
    expect(
      (inspectedAgent?.registry as unknown as { deps?: { toolOutputStore?: ToolOutputFileStore } })?.deps
        ?.toolOutputStore,
    ).toBe(outputStore);
  });

  it("wait resolves when agent completes", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("finished")),
      }),
    );
    const { threadId } = registry.spawn({
      prompt: "task",
      description: "",
      agentType: "general",
    });
    const { status, timedOut } = await registry.wait([threadId], 5000);
    expect(timedOut).toBe(false);
    expect(status[threadId]).toBeDefined();
    expect(isFinal(status[threadId])).toBe(true);
  });

  it("clears a long wait timer after the agent completes first", async () => {
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      const registry = new AgentRegistry(
        makeCollabDeps({
          sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("finished")),
        }),
      );
      const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
      const callsBeforeWait = clearTimeoutSpy.mock.calls.length;

      const result = await registry.wait([threadId], 900_000);

      expect(result.timedOut).toBe(false);
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(callsBeforeWait);
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  it("wait returns completed status with output", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("my output")),
      }),
    );
    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    const { status } = await registry.wait([threadId], 5000);
    const s = status[threadId];
    expect(s.kind).toBe("completed");
    if (s.kind === "completed") {
      expect(s.output).toContain("my output");
    }
  });

  it("wait has ALL semantics and preserves requested order when children complete in reverse", async () => {
    const events: AgentEvent[] = [];
    const deferred = makeDeferredSessionManagerFactory();
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: deferred.factory,
      }),
    );
    const first = registry.spawn({ prompt: "first", description: "first", agentType: "general" });
    const second = registry.spawn({ prompt: "second", description: "second", agentType: "general" });
    await Promise.all(deferred.controls.map((control) => control.started));

    let settled = false;
    const waiting = registry.wait([first.threadId, second.threadId], 5_000).then((result) => {
      settled = true;
      return result;
    });
    deferred.controls[1]!.complete("second output");
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.controls[0]!.complete("first output");
    const result = await waiting;
    expect(result.timedOut).toBe(false);
    expect(Object.keys(result.status)).toEqual([first.threadId, second.threadId]);
    expect(result.status[first.threadId]).toEqual({ kind: "completed", output: "first output" });
    expect(result.status[second.threadId]).toEqual({ kind: "completed", output: "second output" });
    const waitEnd = events.findLast((event) => event.type === "collab_wait_end");
    expect(waitEnd?.type).toBe("collab_wait_end");
    if (waitEnd?.type !== "collab_wait_end") throw new Error("Missing wait_end event.");
    expect(waitEnd.agentStatuses.map((status) => status.threadId)).toEqual([first.threadId, second.threadId]);
  });

  it("keeps a timed-out wait snapshot stable and suppresses its late updates", async () => {
    const deferred = makeDeferredSessionManagerFactory();
    const registry = new AgentRegistry(makeCollabDeps({ sessionManagerFactory: deferred.factory }));
    const child = registry.spawn({ prompt: "late", description: "late", agentType: "general" });
    await deferred.controls[0]!.started;
    const updates: string[] = [];

    const result = await registry.wait([child.threadId], 1, (update) => updates.push(update));
    expect(result.timedOut).toBe(true);
    const returnedSnapshot = structuredClone(result.status);
    const returnedUpdateCount = updates.length;

    deferred.controls[0]!.complete("late output");
    const later = await registry.wait([child.threadId], 1_000);
    expect(later.status[child.threadId]).toEqual({ kind: "completed", output: "late output" });
    expect(result.status).toEqual(returnedSnapshot);
    expect(updates).toHaveLength(returnedUpdateCount);
  });

  it("keeps an aborted wait snapshot stable and suppresses its late updates", async () => {
    const deferred = makeDeferredSessionManagerFactory();
    const registry = new AgentRegistry(makeCollabDeps({ sessionManagerFactory: deferred.factory }));
    const child = registry.spawn({ prompt: "late", description: "late", agentType: "general" });
    await deferred.controls[0]!.started;
    const updates: string[] = [];
    const controller = new AbortController();

    const waiting = registry.wait([child.threadId], 60_000, (update) => updates.push(update), controller.signal);
    controller.abort();
    const result = await waiting;
    expect(result.timedOut).toBe(true);
    const returnedSnapshot = structuredClone(result.status);
    const returnedUpdateCount = updates.length;

    deferred.controls[0]!.complete("late output");
    const later = await registry.wait([child.threadId], 1_000);
    expect(later.status[child.threadId]).toEqual({ kind: "completed", output: "late output" });
    expect(result.status).toEqual(returnedSnapshot);
    expect(updates).toHaveLength(returnedUpdateCount);
  });

  it("emits wait_end when waiting on an already completed agent", async () => {
    const events: AgentEvent[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("already done")),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);
    events.length = 0;

    const { status, timedOut } = await registry.wait([threadId], 5000);

    expect(timedOut).toBe(false);
    expect(status[threadId]?.kind).toBe("completed");
    expect(
      events.some(
        (event) =>
          event.type === "collab_wait_end" &&
          event.timedOut === false &&
          event.agentStatuses.some((agent) => agent.threadId === threadId && agent.status === "completed"),
      ),
    ).toBe(true);
  });

  it("emits completed spawn_end when child finishes normally", async () => {
    const events: AgentEvent[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("final output")),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);

    expect(
      events.some(
        (event) =>
          event.type === "collab_spawn_end" &&
          event.childThreadId === threadId &&
          event.status === "completed" &&
          event.message === "final output",
      ),
    ).toBe(true);
  });

  it("rejects spawn when depth is 0", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        depth: 0,
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    expect(() => registry.spawn({ prompt: "task", description: "", agentType: "general" })).toThrow(
      /Max agent nesting depth reached/,
    );
  });

  it("allows spawn when depth is 1 (root spawns one level)", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        depth: 1,
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    expect(registry.getStatus(threadId).kind).toMatch(/pending|running/);
  });

  it("rejects when maxAgents exceeded", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        maxAgents: 2,
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    registry.spawn({ prompt: "task1", description: "", agentType: "general" });
    registry.spawn({ prompt: "task2", description: "", agentType: "general" });
    expect(() => registry.spawn({ prompt: "task3", description: "", agentType: "general" })).toThrow(
      /Max active agents/,
    );
  });

  it("throws for unknown agent ID in wait", async () => {
    const registry = new AgentRegistry(makeCollabDeps());
    await expect(registry.wait(["unknown-id"], 1000)).rejects.toThrow(/Unknown agent/);
  });

  it("unknown child references expose exact owned IDs without silently targeting another agent", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("Verified review")),
      }),
    );
    const child = registry.spawn({ prompt: "Review", description: "Read-only review" });
    await registry.wait([child.threadId], 1000);
    const typo = `${child.threadId}-typo`;
    await expect(registry.wait([typo], 1000)).rejects.toThrow(`"threadId":"${child.threadId}"`);
    expect(() => registry.spawn({ prompt: "Continue", description: "Review", resumeId: typo })).toThrow(
      `"threadId":"${child.threadId}"`,
    );
    await expect(registry.sendInput(typo, "Continue")).rejects.toThrow(`"threadId":"${child.threadId}"`);
    await expect(registry.close(typo)).rejects.toThrow(`"threadId":"${child.threadId}"`);
    expect(registry.getKnownAgents()).toHaveLength(1);
    const recovered = await registry.wait([child.threadId], 1000);
    expect(recovered.status[child.threadId]).toEqual({ kind: "completed", output: "Verified review" });
    await registry.shutdownAll();
  });

  it("getNickname returns undefined for unknown agent", () => {
    const registry = new AgentRegistry(makeCollabDeps());
    expect(registry.getNickname("bad-id")).toBeUndefined();
  });

  it("shutdownAll clears every tracked agent", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("done")),
      }),
    );
    const first = registry.spawn({ prompt: "task1", description: "", agentType: "general" });
    const second = registry.spawn({ prompt: "task2", description: "", agentType: "general" });
    await registry.shutdownAll();

    expect(registry.getKnownAgents()).toEqual([]);
    expect(() => registry.getStatus(first.threadId)).toThrow(/Unknown agent/);
    expect(() => registry.getStatus(second.threadId)).toThrow(/Unknown agent/);
  });

  it("close aborts agent and returns final status", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("result")),
      }),
    );
    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    const finalStatus = await registry.close(threadId);
    expect(isFinal(finalStatus)).toBe(true);
    // Agent is retained with shutdown status (not deleted)
    expect(registry.getStatus(threadId)).toEqual({ kind: "shutdown" });
  });

  it("two unique nicknames for two agents", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    const r1 = registry.spawn({ prompt: "task1", description: "", agentType: "general" });
    const r2 = registry.spawn({ prompt: "task2", description: "", agentType: "general" });
    expect(r1.nickname).not.toBe(r2.nickname);
  });

  it("restoreAgent registers agent as shutdown", () => {
    const registry = new AgentRegistry(makeCollabDeps());
    registry.restoreAgent("sess-9999", "RestoredBot");
    expect(registry.getNickname("sess-9999")).toBe("RestoredBot");
    expect(registry.getStatus("sess-9999")).toEqual({ kind: "shutdown" });
  });

  it("resumes a known restored child with its historical session id and nickname", async () => {
    const events: AgentEvent[] = [];
    let capturedConfig: SessionManagerConfig | undefined;
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: (config) => {
          capturedConfig = config;
          const manager = makeMockSessionManagerFactory(makeAssistant("follow-up"))!(config);
          return Object.assign(manager, { resume: async () => true });
        },
      }),
    );
    registry.restoreAgent("sess-historical-1", "RestoredBot");

    const resumed = registry.spawn({
      prompt: "follow up",
      description: "continue",
      agentType: "general",
      resumeId: "sess-historical-1",
    });
    await registry.wait([resumed.threadId], 5000);

    expect(resumed).toEqual({ threadId: "sess-historical-1", nickname: "RestoredBot" });
    expect(capturedConfig?.sessionId).toBe("sess-historical-1");
    expect(registry.getKnownAgents()).toEqual([
      {
        threadId: "sess-historical-1",
        nickname: "RestoredBot",
        description: "continue",
        status: { kind: "completed", output: "follow-up" },
      },
    ]);
    expect(
      events.filter((event) => "childThreadId" in event).every((event) => event.childThreadId === "sess-historical-1"),
    ).toBe(true);
  });

  it("preserves restored child policy and rejects role, model, or nesting escalation", () => {
    let factoryCalls = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: (config) => {
          factoryCalls++;
          return makeMockSessionManagerFactory(makeAssistant("unexpected"))!(config);
        },
      }),
    );
    registry.restoreAgent("sess-readonly-1", "ReadonlyBot", {
      agentType: "explore",
      modelClass: "lite",
      allowedTools: ["read"],
      allowNestedAgents: false,
    });

    const attempts = [
      { agentType: "general", modelClass: "lite" as const, allowNestedAgents: false },
      { agentType: "explore", modelClass: "general" as const, allowNestedAgents: false },
      { agentType: "explore", modelClass: "lite" as const, allowNestedAgents: true },
    ];

    for (const policy of attempts) {
      expect(() =>
        registry.spawn({
          prompt: "follow up",
          description: "continue",
          resumeId: "sess-readonly-1",
          ...policy,
        }),
      ).toThrow(/immutable policy/);
    }
    expect(factoryCalls).toBe(0);
  });

  it("applies the immutable restored policy when resume omits policy fields", async () => {
    let inspectedAgent: RuntimeAgent | undefined;
    const events: AgentEvent[] = [];
    const inspectingFactory = makeInspectingSessionManagerFactory((agent) => {
      inspectedAgent = agent;
    });
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: { provider: "openai", modelId: "gpt-6.1-sol" },
        parentTools: [makeTool("read"), makeTool("edit"), makeTool("spawn_agent")],
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: (config) =>
          Object.assign(inspectingFactory(config), {
            resume: async () => true,
          }),
      }),
    );
    registry.restoreAgent("sess-readonly-2", "ReadonlyBot", {
      agentType: "explore",
      modelClass: "lite",
      allowedTools: ["read"],
      allowNestedAgents: false,
    });

    const resumed = registry.spawn({
      prompt: "follow up",
      description: "continue",
      resumeId: "sess-readonly-2",
    });
    await registry.wait([resumed.threadId], 5000);

    expect(inspectedAgent?.model.modelId).toBe("gpt-6-luna");
    expect(inspectedAgent?.tools.map((tool) => tool.name)).toEqual(["read", "exec", "exec_wait"]);
    expect(inspectedAgent?.systemPrompt).toContainEqual({
      label: "nested_subagent_policy",
      content:
        "Nested sub-agent delegation is disabled for this run. Do not call spawn_agent, wait, send_input, or close_agent, and do not attempt to coordinate additional sub-agents.",
    });
    expect(events).toContainEqual(expect.objectContaining({ type: "collab_spawn_begin", agentType: "explore" }));
  });

  it("does not discard a restored policy when its original agent type is unavailable", () => {
    let factoryCalls = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: (config) => {
          factoryCalls++;
          return makeMockSessionManagerFactory(makeAssistant("unexpected"))!(config);
        },
      }),
    );
    registry.restoreAgent("sess-retired-role", "RetiredBot", {
      agentType: "retired-readonly-role",
      modelClass: "lite",
      allowedTools: ["read"],
      allowNestedAgents: false,
    });

    expect(() =>
      registry.spawn({
        prompt: "follow up",
        description: "continue",
        resumeId: "sess-retired-role",
      }),
    ).toThrow(/Unknown or unavailable agent type: retired-readonly-role/);
    expect(factoryCalls).toBe(0);
  });

  it("applies a normalized legacy resume tool allowlist", async () => {
    let inspectedAgent: RuntimeAgent | undefined;
    const inspectingFactory = makeInspectingSessionManagerFactory((agent) => {
      inspectedAgent = agent;
    });
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("grep"), makeTool("edit")],
        sessionManagerFactory: (config) =>
          Object.assign(inspectingFactory(config), {
            resume: async () => true,
          }),
      }),
    );
    registry.restoreAgent("sess-tool-set", "SetBot", {
      agentType: "explore",
      modelClass: "lite",
      allowedTools: ["grep", "read", "grep"],
      allowNestedAgents: false,
    });

    const resumed = registry.spawn({
      prompt: "follow up",
      description: "continue",
      resumeId: "sess-tool-set",
    });
    await registry.wait([resumed.threadId], 5000);

    expect(inspectedAgent?.tools.map((tool) => tool.name)).toEqual(["read", "grep", "exec", "exec_wait"]);
  });

  it("rejects resuming a child that is still active", async () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("finished")),
      }),
    );
    const active = registry.spawn({ prompt: "first task", description: "active", agentType: "general" });

    expect(() =>
      registry.spawn({
        prompt: "overlapping follow-up",
        description: "must not replace active entry",
        agentType: "general",
        resumeId: active.threadId,
      }),
    ).toThrow(/Cannot resume active agent/);

    await registry.wait([active.threadId], 5000);
  });

  it("reports an error instead of creating a replacement when the resumed session is missing", async () => {
    let createCalls = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: (config) => {
          const manager = makeMockSessionManagerFactory(makeAssistant("must not run"))!(config);
          return Object.assign(manager, {
            create: async () => {
              createCalls++;
            },
            resume: async () => false,
          });
        },
      }),
    );
    registry.restoreAgent("sess-missing-1", "MissingBot");

    const resumed = registry.spawn({
      prompt: "follow up",
      description: "continue",
      agentType: "general",
      resumeId: "sess-missing-1",
    });
    const { status } = await registry.wait([resumed.threadId], 5000);

    expect(status[resumed.threadId]).toEqual({
      kind: "errored",
      error: "Unable to resume agent session: sess-missing-1",
    });
    expect(createCalls).toBe(0);
  });

  it("rejects an unsafe restored resume id before constructing a session manager", () => {
    let factoryCalls = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: (config) => {
          factoryCalls++;
          return makeMockSessionManagerFactory(makeAssistant("unexpected"))!(config);
        },
      }),
    );
    registry.restoreAgent("../../untrusted", "UnsafeBot");

    expect(() =>
      registry.spawn({
        prompt: "follow up",
        description: "continue",
        agentType: "general",
        resumeId: "../../untrusted",
      }),
    ).toThrow(/Invalid resume target/);
    expect(factoryCalls).toBe(0);
  });

  it("rejects an unknown resume target before constructing a session manager", () => {
    let factoryCalls = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: (config) => {
          factoryCalls++;
          return makeMockSessionManagerFactory(makeAssistant("unexpected"))!(config);
        },
      }),
    );

    expect(() =>
      registry.spawn({
        prompt: "follow up",
        description: "continue",
        agentType: "general",
        resumeId: "missing-session-1",
      }),
    ).toThrow(/Unknown resume target/);
    expect(factoryCalls).toBe(0);
  });

  it("getKnownAgents reflects final completion after a timed out wait", async () => {
    let resolveRun: (() => void) | null = null;
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: () => {
          const listeners = new Set<(event: AgentEvent) => void>();
          return {
            create: async () => {},
            resume: async () => false,
            list: async () => [],
            getContext: () => [],
            subscribe: (fn: (event: AgentEvent) => void) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            run: async () => {
              await new Promise<void>((resolve) => {
                resolveRun = () => {
                  const assistant = makeAssistant("late final");
                  for (const fn of listeners) {
                    fn({ type: "message_start", itemId: "late-item", message: assistant });
                    fn({ type: "message_end", itemId: "late-item", message: assistant });
                  }
                  resolve();
                };
              });
            },
            waitForWrites: async () => {},
            steer: () => {},
            hasPendingMessages: () => false,
            popPendingMessages: () => null,
            appendModeChange: () => {},
            get sessionPath() {
              return null;
            },
            get sessionId() {
              return "late-session-1";
            },
            get entryCount() {
              return 0;
            },
          } as never;
        },
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    const firstWait = await registry.wait([threadId], 1);
    expect(firstWait.timedOut).toBe(true);
    expect(firstWait.status[threadId]?.kind === "pending" || firstWait.status[threadId]?.kind === "running").toBe(true);

    resolveRun?.();
    await registry.wait([threadId], 1000);

    expect(registry.getKnownAgents()).toEqual([
      {
        threadId,
        nickname: registry.getNickname(threadId)!,
        description: "",
        status: { kind: "completed", output: "late final" },
      },
    ]);
  });

  it("restoreAgent skips if agent already exists", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    const { threadId, nickname } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    registry.restoreAgent(threadId, "DifferentNick");
    // Original nickname preserved — restore was a no-op
    expect(registry.getNickname(threadId)).toBe(nickname);
  });

  it("restored agents do not count toward maxAgents", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        maxAgents: 2,
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
      }),
    );
    registry.restoreAgent("sess-old-1", "Old1");
    registry.restoreAgent("sess-old-2", "Old2");
    // Can still spawn 2 active agents despite 2 restored (shutdown) agents
    registry.spawn({ prompt: "task1", description: "", agentType: "general" });
    registry.spawn({ prompt: "task2", description: "", agentType: "general" });
    // 3rd active would exceed limit
    expect(() => registry.spawn({ prompt: "task3", description: "", agentType: "general" })).toThrow(
      /Max active agents/,
    );
  });

  it("spawn passes parentSessionId to child SessionManager config", () => {
    let capturedConfig: SessionManagerConfig | undefined;
    const registry = new AgentRegistry(
      makeCollabDeps({
        getParentSessionId: () => "parent-xyz",
        sessionManagerFactory: (config) => {
          capturedConfig = config;
          return makeMockSessionManagerFactory(makeAssistant("ok"))!(config);
        },
      }),
    );
    registry.spawn({ prompt: "test", description: "", agentType: "general" });
    expect(capturedConfig?.parentSession).toBe("parent-xyz");
  });

  it("emits immediate errored spawn_end when child fails before wait", async () => {
    const events: AgentEvent[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: makeMockSessionManagerFactory(new Error("model not found")),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });

    const { status } = await registry.wait([threadId], 5000);
    expect(status[threadId]?.kind).toBe("errored");

    const spawnEndErrored = events.find(
      (event) =>
        event.type === "collab_spawn_end" &&
        event.childThreadId === threadId &&
        event.status === "errored" &&
        event.message?.includes("model not found"),
    );
    expect(spawnEndErrored).toBeDefined();
  });

  it("marks child run exceptions as errored instead of completed with no output", async () => {
    const events: AgentEvent[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        onCollabEvent: (event) => events.push(event),
        sessionManagerFactory: () => {
          const sessionId = "run-throws-session-1";
          const listeners = new Set<(event: AgentEvent) => void>();
          return {
            create: async () => {},
            resume: async () => false,
            list: async () => [],
            getContext: () => [],
            subscribe: (fn: (event: AgentEvent) => void) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            run: async () => {
              throw new Error("child failed before first message");
            },
            waitForWrites: async () => {},
            steer: () => {},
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
          } as never;
        },
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    const { status } = await registry.wait([threadId], 5000);

    expect(status[threadId]).toEqual({ kind: "errored", error: "child failed before first message" });
    expect(
      events.some(
        (event) =>
          event.type === "collab_spawn_end" &&
          event.childThreadId === threadId &&
          event.status === "errored" &&
          event.message === "child failed before first message",
      ),
    ).toBe(true);
  });

  it("allows custom agent names to resolve through the shared definition layer", () => {
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeMockSessionManagerFactory(makeAssistant("ok")),
        agentDefinitions: resolveAvailableAgentDefinitions(getBuiltinAgentDefinitions(), [
          {
            name: "code-reviewer",
            description: "Reviews code",
            filePath: "/tmp/code-reviewer/AGENT.md",
            content: "Review code carefully.",
            tools: ["read"],
            defaultModelClass: "general",
            source: "project",
          },
        ]),
      }),
    );

    const result = registry.spawn({ prompt: "review", description: "", agentType: "code-reviewer" });
    expect(typeof result.threadId).toBe("string");
  });

  it("uses the built-in agent default model class", async () => {
    const observedModels: string[] = [];
    const parentModelRef = { provider: "anthropic", modelId: "claude-opus-5-5" } as const;
    const exploreDefinition = getBuiltinAgentDefinitions().find((definition) => definition.name === "explore");
    expect(exploreDefinition?.defaultModelClass).toBeDefined();
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: parentModelRef,
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => observedModels.push(agent.model.modelId)),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "explore", description: "", agentType: "explore" });
    await registry.wait([threadId], 5000);

    const expected = resolveModelForClass(resolveModel(parentModelRef), exploreDefinition!.defaultModelClass!);
    expect(observedModels).toEqual([expected.modelId]);
  });

  it("uses a custom agent default model class", async () => {
    const observedModels: string[] = [];
    const parentModelRef = { provider: "anthropic", modelId: "claude-opus-5-5" } as const;
    const defaultModelClass = "lite" as const;
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: parentModelRef,
        agentDefinitions: resolveAvailableAgentDefinitions(getBuiltinAgentDefinitions(), [
          {
            name: "quick-reviewer",
            description: "Reviews quickly",
            filePath: "/tmp/quick-reviewer/AGENT.md",
            content: "Review quickly.",
            tools: ["read"],
            defaultModelClass,
            source: "project",
          },
        ]),
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => observedModels.push(agent.model.modelId)),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "review", description: "", agentType: "quick-reviewer" });
    await registry.wait([threadId], 5000);

    const expected = resolveModelForClass(resolveModel(parentModelRef), defaultModelClass);
    expect(observedModels).toEqual([expected.modelId]);
  });

  it("uses xhigh effort for a role with an explicit pro class", async () => {
    const observedEfforts: string[] = [];
    const definitions = getBuiltinAgentDefinitions().map((definition) =>
      definition.name === "general" ? { ...definition, defaultModelClass: "pro" as const } : definition,
    );
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: { provider: "openai", modelId: "gpt-6-astra" },
        effort: "low",
        agentDefinitions: definitions,
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => observedEfforts.push(agent.effort)),
      }),
    );
    const { threadId } = registry.spawn({ prompt: "work", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);
    expect(observedEfforts).toEqual(["xhigh"]);
  });

  it("inherits the exact parent model and effort when an agent has no class", async () => {
    const observedModels: string[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: { provider: "openai", modelId: "gpt-6-astra" },
        effort: "max",
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          observedModels.push(agent.model.modelId);
          expect(agent.effort).toBe("max");
        }),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "work", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);

    expect(observedModels).toEqual(["gpt-6-astra"]);
  });

  it("inherits the current parent model and effort on restore when no class was saved", async () => {
    const observed: Array<{ modelId: string; effort: string }> = [];
    const inspectingFactory = makeInspectingSessionManagerFactory((agent) => {
      observed.push({ modelId: agent.model.modelId, effort: agent.effort });
    });
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: { provider: "openai", modelId: "gpt-6-astra" },
        effort: "max",
        sessionManagerFactory: (config) => Object.assign(inspectingFactory(config), { resume: async () => true }),
      }),
    );
    registry.restoreAgent("classless-child", "Inherited", { agentType: "explore", allowNestedAgents: false });
    const { threadId } = registry.spawn({ prompt: "continue", description: "", resumeId: "classless-child" });
    await registry.wait([threadId], 5000);
    expect(observed).toEqual([{ modelId: "gpt-6-astra", effort: "max" }]);
  });

  it("keeps classless inheritance when resuming a child after the parent model changes", async () => {
    const observed: Array<{ modelId: string; effort: string }> = [];
    const inspectingFactory = makeInspectingSessionManagerFactory((agent) => {
      observed.push({ modelId: agent.model.modelId, effort: agent.effort });
    });
    const factory = (config: SessionManagerConfig) =>
      Object.assign(inspectingFactory(config), { resume: async () => true });
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: { provider: "openai", modelId: "gpt-6-astra" },
        effort: "max",
        sessionManagerFactory: factory,
      }),
    );
    const child = registry.spawn({ prompt: "start", description: "", agentType: "general" });
    await registry.wait([child.threadId], 5000);
    registry.updateDeps(
      makeCollabDeps({
        model: { provider: "anthropic", modelId: "claude-fable-5-1" },
        effort: "xhigh",
        sessionManagerFactory: factory,
      }),
    );
    const resumed = registry.spawn({ prompt: "continue", description: "", resumeId: child.threadId });
    await registry.wait([resumed.threadId], 5000);
    expect(observed).toEqual([
      { modelId: "gpt-6-astra", effort: "max" },
      { modelId: "claude-fable-5-1", effort: "xhigh" },
    ]);
  });

  it("excludes collab tools and binds the image loader to the child cwd", async () => {
    let childToolNames: string[] = [];
    let childImageLoader: LocalImageLoader | undefined;
    const childCwd = await mkdtemp(join(tmpdir(), "diligent-child-image-loader-"));
    try {
      await writeFile(join(childCwd, "image.png"), "child-image");
      const registry = new AgentRegistry(
        makeCollabDeps({
          cwd: childCwd,
          parentTools: [makeTool("read"), makeTool("spawn_agent"), makeTool("wait")],
          sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
            childToolNames = agent.tools.map((tool) => tool.name);
            childImageLoader = (agent as unknown as { localImageLoader?: LocalImageLoader }).localImageLoader;
          }),
        }),
      );

      const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
      await registry.wait([threadId], 5000);
      const bytes = await childImageLoader?.load({ type: "local_image", path: "image.png", mediaType: "image/png" });

      expect(childToolNames).toContain("read");
      expect(childToolNames).not.toContain("spawn_agent");
      expect(childToolNames).not.toContain("wait");
      expect(Buffer.from(bytes!).toString("utf8")).toBe("child-image");
    } finally {
      await rm(childCwd, { recursive: true, force: true });
    }
  });

  it("logs zero-tool diagnostics with each filtering step", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new AgentRegistry(
        makeCollabDeps({
          parentTools: [makeTool("read"), makeTool("grep"), makeTool("spawn_agent")],
          agentDefinitions: resolveAvailableAgentDefinitions(getBuiltinAgentDefinitions(), [
            {
              name: "no-tools",
              description: "Agent with an invalid tool cap",
              filePath: "/tmp/no-tools/AGENT.md",
              content: "Inspect without tools.",
              tools: ["missing_tool"],
              source: "project",
            },
          ]),
          sessionManagerFactory: makeInspectingSessionManagerFactory(() => {}),
        }),
      );

      const { threadId } = registry.spawn({
        prompt: "task",
        description: "",
        agentType: "no-tools",
      });
      await registry.wait([threadId], 5000);

      const warning = warnSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(warning).toContain("with zero tools after filtering");
      expect(warning).toContain("Parent tools: [read, grep, spawn_agent]");
      expect(warning).toContain("Agent definition: name=no-tools, readonly=false, allowedTools=[missing_tool]");
      expect(warning).toContain("Effective policy: allowNestedAgents=false, allowedTools=[(inherit all)]");
      expect(warning).toContain("after nested-collab exclusion: kept [read, grep], removed [spawn_agent]");
      expect(warning).toContain("after agent allowedTools allow-list: kept [(none)], removed [read, grep]");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("allows all collab tools when nested agents are explicitly enabled", async () => {
    let childToolNames: string[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("spawn_agent"), makeTool("wait")],
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          childToolNames = agent.tools.map((tool) => tool.name);
        }),
      }),
    );

    const { threadId } = registry.spawn({
      prompt: "task",
      description: "",
      agentType: "general",
      allowNestedAgents: true,
    });
    await registry.wait([threadId], 5000);

    expect(childToolNames).toContain("read");
    expect(childToolNames).toContain("spawn_agent");
    expect(childToolNames).toContain("wait");
  });

  it("injects an explicit nested-subagent policy into the child system prompt", async () => {
    let systemSections: Array<{ label: string; content: string }> = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          systemSections = agent.systemPrompt.map((section) => ({ label: section.label, content: section.content }));
        }),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);

    const policy = systemSections.find((section) => section.label === "nested_subagent_policy");
    expect(policy?.content).toContain("Nested sub-agent delegation is disabled");
    expect(policy?.content).toContain("Do not call spawn_agent, wait, send_input, or close_agent");
  });

  it("ignores an explicitly passed child model class; the child inherits the parent's effort", async () => {
    const observedEfforts: string[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        effort: "max",
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          observedEfforts.push(agent.effort);
        }),
      }),
    );

    // The parent may not choose a child's model class. A passed modelClass is ignored; the child inherits
    // the parent's model and effort (an agent overrides this only by declaring model_class in its AGENT.md).
    const child = registry.spawn({ prompt: "task", description: "", agentType: "general", modelClass: "lite" });
    await registry.wait([child.threadId], 5000);

    expect(observedEfforts).toEqual(["max"]);
  });

  it("updates reused registry deps so later child spawns see the latest parent model", async () => {
    const observedModels: string[] = [];
    const observedEfforts: string[] = [];
    const initialModel = { provider: "anthropic", modelId: "claude-opus-5-5" } as const;
    const latestModel = { provider: "openai", modelId: "gpt-6.1-sol" } as const;
    const latestEffort = "high" as const;
    const registry = new AgentRegistry(
      makeCollabDeps({
        model: initialModel,
        effort: "medium",
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          observedModels.push(agent.model.modelId);
          observedEfforts.push(agent.effort);
        }),
      }),
    );

    registry.updateDeps(makeCollabDeps({ model: latestModel, effort: latestEffort }));

    const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
    await registry.wait([threadId], 5000);

    expect(observedModels).toEqual([latestModel.modelId]);
    expect(observedEfforts).toEqual([latestEffort]);
  });

  it("creates distinct bundled loop-hook instances for each child with child context", async () => {
    const instances: object[] = [];
    const kinds: string[] = [];
    const sessionIds: Array<string | undefined> = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        agentLoopHookFactories: [
          (context) => {
            kinds.push(context.agentKind);
            sessionIds.push(context.sessionId);
            const hook = { id: `child-${instances.length}` };
            instances.push(hook);
            return [hook];
          },
        ],
        sessionManagerFactory: makeInspectingSessionManagerFactory(() => {}),
      }),
    );

    const first = registry.spawn({ prompt: "one", description: "", agentType: "general" });
    const second = registry.spawn({ prompt: "two", description: "", agentType: "general" });
    await registry.wait([first.threadId, second.threadId], 5000);

    expect(kinds).toEqual(["child", "child"]);
    expect(sessionIds).toEqual([first.threadId, second.threadId]);
    expect(instances).toHaveLength(2);
    expect(instances[0]).not.toBe(instances[1]);
  });

  it("lets main-only loop-hook factories opt out of child agents", async () => {
    let createdHooks = 0;
    const registry = new AgentRegistry(
      makeCollabDeps({
        agentLoopHookFactories: [
          (context) => {
            if (context.agentKind !== "main") return [];
            createdHooks++;
            return [{ id: "main-only" }];
          },
        ],
        sessionManagerFactory: makeInspectingSessionManagerFactory(() => {}),
      }),
    );
    const child = registry.spawn({ prompt: "one", description: "", agentType: "general" });
    await registry.wait([child.threadId], 5000);
    expect(createdHooks).toBe(0);
  });
});

// ─── resolveChildToolAccess (pure function) edge-case tests ────────────────────

describe("resolveChildToolAccess", () => {
  it("passes the fully decorated inherited tool to the child fork", async () => {
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "general");
    if (!agentDef) throw new Error("general agent definition not found");
    const base: ChildForkableTool = {
      ...makeTool("checkpoint"),
      [FORK_TOOL_FOR_CHILD]: (inheritedTool) => ({ ...inheritedTool }),
    };
    let wrapperCalls = 0;
    const decorated: ChildForkableTool = {
      ...base,
      execute: async () => {
        wrapperCalls++;
        return { output: "decorated" };
      },
    };

    const child = resolveChildToolAccess([decorated], {}, agentDef).childTools[0];

    expect(await child?.execute({}, {} as never)).toEqual({ output: "decorated" });
    expect(wrapperCalls).toBe(1);
  });

  it("forks allowed inherited tools at each child boundary", () => {
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "general");
    if (!agentDef) throw new Error("general agent definition not found");
    let currentTurn = "turn-a";
    let forks = 0;
    const base = makeTool("checkpoint");
    const frozenTool = (turn: string): ChildForkableTool => ({
      ...base,
      description: turn,
      [FORK_TOOL_FOR_CHILD]: () => {
        forks++;
        return frozenTool(turn);
      },
    });
    const parent: ChildForkableTool = {
      ...base,
      [FORK_TOOL_FOR_CHILD]: () => {
        forks++;
        return frozenTool(currentTurn);
      },
    };

    const first = resolveChildToolAccess([parent], {}, agentDef).childTools[0];
    currentTurn = "turn-b";
    const nested = resolveChildToolAccess([first], {}, agentDef).childTools[0];

    expect(first).not.toBe(parent);
    expect(nested).not.toBe(first);
    expect(first?.description).toBe("turn-a");
    expect(nested?.description).toBe("turn-a");
    expect(forks).toBe(2);
  });

  it("readonly (plan-mode) agent definition excludes write tools from child", () => {
    const parentTools = [makeTool("read"), makeTool("bash"), makeTool("edit"), makeTool("grep")];
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "explore");
    if (!agentDef) throw new Error("explore agent definition not found");

    const { childTools } = resolveChildToolAccess(parentTools, {}, agentDef);

    const names = childTools.map((tool) => tool.name);
    expect(names).toContain("read");
    expect(names).toContain("grep");
    expect(names).not.toContain("bash");
    expect(names).not.toContain("edit");
  });

  it("collab tools excluded from childTools even when allowNestedAgents=true", () => {
    const parentTools = [makeTool("read"), makeTool("spawn_agent"), makeTool("wait")];
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "general");
    if (!agentDef) throw new Error("general agent definition not found");

    const { childTools, nestedCollabEnabled } = resolveChildToolAccess(
      parentTools,
      { allowNestedAgents: true },
      agentDef,
    );

    expect(nestedCollabEnabled).toBe(true);
    const names = childTools.map((tool) => tool.name);
    expect(names).toContain("read");
    expect(names).not.toContain("spawn_agent");
    expect(names).not.toContain("wait");
  });

  it("nestedCollabEnabled=false when allowNestedAgents is not set", () => {
    const parentTools = [makeTool("read"), makeTool("spawn_agent"), makeTool("wait")];
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "general");
    if (!agentDef) throw new Error("general agent definition not found");

    const { nestedCollabEnabled, childTools } = resolveChildToolAccess(parentTools, {}, agentDef);

    expect(nestedCollabEnabled).toBe(false);
    expect(childTools.map((tool) => tool.name)).toContain("read");
    expect(childTools.map((tool) => tool.name)).not.toContain("spawn_agent");
  });

  it("a restored legacy allowedTools policy intersects with parent tools after mode filtering", () => {
    const parentTools = [makeTool("read"), makeTool("bash"), makeTool("grep"), makeTool("edit")];
    const agentDef = resolveAgentDefinition(getBuiltinAgentDefinitions(), "general");
    if (!agentDef) throw new Error("general agent definition not found");

    const { childTools } = resolveChildToolAccess(parentTools, { allowedTools: ["read", "bash"] }, agentDef);

    const names = childTools.map((tool) => tool.name);
    expect(names).toContain("read");
    expect(names).toContain("bash");
    expect(names).not.toContain("grep");
    expect(names).not.toContain("edit");
  });
});

// ─── Tool filtering integration edge-case tests ────────────────────────────────

describe("AgentRegistry tool filtering edge cases", () => {
  it("spawn with readonly agent type (explore) excludes plan-mode write tools from child", async () => {
    let childToolNames: string[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("bash"), makeTool("edit"), makeTool("grep")],
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          childToolNames = agent.tools.map((tool) => tool.name);
        }),
      }),
    );

    const { threadId } = registry.spawn({ prompt: "read-only survey", description: "", agentType: "explore" });
    await registry.wait([threadId], 5000);

    expect(childToolNames).toContain("read");
    expect(childToolNames).toContain("grep");
    expect(childToolNames).not.toContain("bash");
    expect(childToolNames).not.toContain("edit");
  });

  it("mode change via updateDeps propagates to subsequently spawned child tool sets", async () => {
    const toolSetsObserved: string[][] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("bash"), makeTool("grep")],
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          toolSetsObserved.push(agent.tools.map((tool) => tool.name));
        }),
      }),
    );

    const t1 = registry.spawn({ prompt: "task1", description: "", agentType: "general" });
    await registry.wait([t1.threadId], 5000);

    registry.updateDeps(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("grep")],
      }),
    );

    const t2 = registry.spawn({ prompt: "task2", description: "", agentType: "general" });
    await registry.wait([t2.threadId], 5000);

    expect(toolSetsObserved[0]).toContain("bash");
    expect(toolSetsObserved[1]).not.toContain("bash");
    expect(toolSetsObserved[1]).toContain("read");
    expect(toolSetsObserved[1]).toContain("grep");
  });

  it("parent collab tool instances never appear while fresh nested collab tools are injected", async () => {
    let childToolNames: string[] = [];
    const registry = new AgentRegistry(
      makeCollabDeps({
        parentTools: [makeTool("read"), makeTool("spawn_agent"), makeTool("wait"), makeTool("close_agent")],
        sessionManagerFactory: makeInspectingSessionManagerFactory((agent) => {
          childToolNames = agent.tools.map((tool) => tool.name);
        }),
      }),
    );

    // The parent's collab tool instances must not appear in the child;
    // buildDefaultTools creates fresh tools bound to the child's registry.
    const { threadId } = registry.spawn({
      prompt: "task",
      description: "",
      agentType: "general",
      allowNestedAgents: true,
    });
    await registry.wait([threadId], 5000);

    expect(childToolNames).toContain("read");
    expect(childToolNames).toContain("spawn_agent");
    expect(childToolNames).toContain("wait");
    expect(childToolNames).toContain("close_agent");
  });

  it("zero-tool diagnostic fires when parent has only collab tools and nesting is disabled", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new AgentRegistry(
        makeCollabDeps({
          parentTools: [makeTool("spawn_agent"), makeTool("wait"), makeTool("close_agent")],
          sessionManagerFactory: makeInspectingSessionManagerFactory(() => {}),
        }),
      );

      const { threadId } = registry.spawn({ prompt: "task", description: "", agentType: "general" });
      await registry.wait([threadId], 5000);

      const warning = warnSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(warning).toContain("with zero tools after filtering");
      expect(warning).toContain("after nested-collab exclusion");
      expect(warning).toContain("kept [(none)]");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
