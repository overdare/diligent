// @summary Goal behavior through the public JSON-RPC boundary
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderResult } from "@diligent/core/provider-contract";
import type { ContentBlock, ThreadGoalResponse } from "@diligent/protocol";
import type { RuntimeConfig, StreamFunction } from "@diligent/runtime";
import { createPermissionEngine, EventStream } from "@diligent/runtime";
import {
  createGoalCompletionStream,
  createSimpleStream,
  createSlowStream,
  createToolUseStream,
} from "./helpers/fake-stream";
import { createProtocolClient, type ProtocolTestClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

const dirs: string[] = [];
const clients: ProtocolTestClient[] = [];
const servers: ReturnType<typeof createTestServer>[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await Promise.all(servers.splice(0).map((server) => server.shutdown()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function setup(streamFunction?: StreamFunction, enabled = true, overrides?: Partial<RuntimeConfig>) {
  const cwd = await mkdtemp(join(tmpdir(), "goal-e2e-"));
  dirs.push(cwd);
  const server = createTestServer({
    cwd,
    streamFunction,
    runtimeToolsConfig: {},
    runtimeConfigOverrides: { diligent: { goals: { enabled } }, ...overrides },
  });
  const client = createProtocolClient(server);
  servers.push(server);
  clients.push(client);
  const threadId = await client.initAndStartThread(cwd);
  return { cwd, client, threadId, server };
}
async function setGoal(client: ProtocolTestClient, threadId: string, extra = {}) {
  return (await client.request("thread/goal/set", {
    threadId,
    action: "set",
    objective: "Verify the fix",
    ...extra,
  })) as ThreadGoalResponse;
}
test("completion rejects failed and control-tool citations but accepts an observed successful result", async () => {
  const verification = (sourceId: string, quote: string) => ({
    status: "complete",
    evidence: "Checked the output",
    verification: [{ requirement: "Produce VERIFIED", sourceId, quote }],
  });
  const stream = createToolUseStream(
    [
      { id: "failure", name: "bash", input: { command: "printf FAILED; exit 1" } },
      { id: "reject-failure", name: "update_goal", input: verification("failure", "FAILED") },
      { id: "inspect", name: "get_goal", input: {} },
      { id: "reject-control", name: "update_goal", input: verification("inspect", "active") },
      { id: "success", name: "bash", input: { command: "printf VERIFIED" } },
      { id: "accept-success", name: "update_goal", input: verification("success", "VERIFIED") },
    ],
    "Done",
  );
  const { client, threadId } = await setup(stream);
  await setGoal(client, threadId);
  await client.waitForNotification("turn/completed");
  const events = client.notifications.flatMap((n) =>
    n.method === "agent/event" && n.params.event.type === "tool_end" ? [n.params.event] : [],
  );
  for (const id of ["reject-failure", "reject-control"])
    expect(events.find((event) => event.toolCallId === id)).toMatchObject({
      isError: true,
      output: expect.stringContaining("evidence source"),
    });
  expect(events.find((event) => event.toolCallId === "accept-success")).toMatchObject({ isError: false });
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal).toMatchObject({
    status: "complete",
    completionEvidence: expect.stringContaining("VERIFIED [success]"),
  });
});

test("a blocker claim ends its run and stops only after distinct consecutive revalidations", async () => {
  let calls = 0;
  const { client, threadId } = await setup((...args) => {
    const run = calls++;
    if (run < 3) return createSimpleStream("Still working")(...args);
    return createToolUseStream(
      [
        {
          id: `blocked-${run}`,
          name: "update_goal",
          input: {
            status: "blocked",
            blockerKey: "missing-access",
            evidence: `Access rechecked on run ${run + 1}`,
          },
        },
      ],
      "Should not sample",
    )(...args);
  });
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "blocked");
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal).toMatchObject({ status: "blocked", turnsUsed: 6, reason: "Access rechecked on run 6" });
  expect(calls).toBe(6);
});
test("automatic continuation stops at evidence-backed completion without fabricating user turns", async () => {
  const first = createSimpleStream("Need another step");
  const complete = createGoalCompletionStream("Verification succeeded");
  let calls = 0;
  const { client, threadId, cwd } = await setup((...args) => (calls++ === 0 ? first : complete)(...args));
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  await client.waitFor(
    (n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete" && n.params.goal.tokensUsed === 6,
  );
  const read = (await client.request("thread/read", { threadId })) as {
    items: Array<{ type: string }>;
    goal: { status: string; turnsUsed: number };
  };
  expect(read.goal).toMatchObject({ status: "complete", turnsUsed: 2 });
  expect(
    client.notifications.filter((n) => n.method === "agent/event" && n.params.event.type === "user_message"),
  ).toHaveLength(0);
  const transcript = (await readFile(join(cwd, ".diligent", "sessions", `${threadId}.jsonl`), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const inputs = transcript.filter((entry) => entry.type === "message" && entry.message.role === "user");
  expect(inputs.length).toBeGreaterThan(0);
  expect(inputs.every((entry) => entry.visibility === "internal" && entry.source === "goal")).toBe(true);
});

test("notification transport failures do not stop automatic goal continuation", async () => {
  const first = createSimpleStream("Need another step");
  const done = createGoalCompletionStream("Verified");
  let calls = 0;
  const { client, threadId, server } = await setup((...args) => (calls++ === 0 ? first : done)(...args));
  const disconnect = server.connect("broken-notifications", {
    send: (message) => {
      if ("method" in message && !("id" in message)) throw new Error("Broken notification transport");
    },
    onMessage: () => {},
  });
  try {
    await setGoal(client, threadId);
    await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
    expect(((await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal).toMatchObject({
      status: "complete",
      turnsUsed: 2,
    });
    expect(
      client.notifications.some(
        (n) => n.method === "thread/goal/updated" && n.params.goal?.reason === "persistence_error",
      ),
    ).toBe(false);
  } finally {
    disconnect();
  }
});

test("an unresponsive notification transport cannot indefinitely stall goal runs", async () => {
  const first = createSimpleStream("Need another step");
  const done = createGoalCompletionStream("Verified");
  let calls = 0;
  const { client, threadId, server } = await setup((...args) => (calls++ === 0 ? first : done)(...args));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const disconnect = server.connect("unresponsive-notifications", { send: () => pending, onMessage: () => {} });
  try {
    await setGoal(client, threadId);
    await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete", 8000);
    expect(((await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal).toMatchObject({
      status: "complete",
      turnsUsed: 2,
    });
  } finally {
    release();
    disconnect();
  }
}, 10000);
test("token budget aborts before the sampled tool callback can report completion", async () => {
  const { client, threadId } = await setup(createGoalCompletionStream("Must not execute"));
  await setGoal(client, threadId, { tokenBudget: 2 });
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "budget_limited");
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal).toMatchObject({ status: "budget_limited", tokensUsed: 2 });
  expect(result.goal?.completionEvidence).toBeUndefined();
});
test("the same thread can load its goal after a failed ledger read", async () => {
  const { client, threadId, cwd } = await setup();
  const ledger = join(cwd, ".diligent", "sessions", "goals", `${threadId}.jsonl`);
  await mkdir(ledger, { recursive: true });
  await expect(client.request("thread/goal/get", { threadId })).rejects.toThrow();

  await rm(ledger, { recursive: true });
  expect(await client.request("thread/goal/get", { threadId })).toEqual({ goal: null, sequence: 0 });
});
test("feature gate permits status reads but prevents creating goals", async () => {
  const { client, threadId } = await setup(undefined, false);
  expect(await client.request("thread/goal/get", { threadId })).toEqual({ goal: null, sequence: 0 });
  await expect(setGoal(client, threadId)).rejects.toThrow("disabled");
});
test("runtime stops three empty continuations without relying on model assertions", async () => {
  const { client, threadId } = await setup(createSimpleStream(""));
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "blocked");
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal).toMatchObject({ status: "blocked", reason: "no_progress", turnsUsed: 3 });
});

test("nonempty assistant output without tools does not trip the empty-run breaker", async () => {
  let calls = 0;
  const text = createSimpleStream("The analysis identifies the next requirement.");
  const complete = createGoalCompletionStream("All requirements verified");
  const { client, threadId } = await setup((...args) => (calls++ < 4 ? text : complete)(...args));
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  expect(((await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal).toMatchObject({
    status: "complete",
    turnsUsed: 5,
  });
});

for (const block of [
  { type: "thinking", thinking: "Analyzing the remaining requirements" },
  {
    type: "thinking",
    thinking: "",
    providerState: { provider: "openai", itemId: "reasoning", encryptedContent: "opaque-provider-reasoning" },
  },
] satisfies ContentBlock[]) {
  test(`reasoning activity survives the empty-run breaker (${block.thinking ? "visible" : "encrypted"})`, async () => {
    const empty = createSimpleStream("");
    const done = createGoalCompletionStream("Verified");
    let calls = 0;
    const { client, threadId } = await setup((...args) => {
      if (calls++ >= 4) return done(...args);
      const stream = new EventStream<ProviderEvent, ProviderResult>(
        (e) => e.type === "done",
        (e) => ({ message: (e as Extract<ProviderEvent, { type: "done" }>).message }),
      );
      void (async () => {
        for await (const event of empty(...args))
          stream.push(event.type === "done" ? { ...event, message: { ...event.message, content: [block] } } : event);
      })();
      return stream;
    });
    await setGoal(client, threadId);
    await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
    expect(((await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal?.turnsUsed).toBe(5);
  });
}

test("goal approval is redelivered after reconnect and cannot execute before an explicit decision", async () => {
  let write: ReturnType<typeof createToolUseStream>;
  const done = createGoalCompletionStream("Verified");
  let calls = 0;
  const { client, threadId, server, cwd } = await setup((...args) => (calls++ < 2 ? write : done)(...args), true, {
    permissionEngine: createPermissionEngine([]),
  });
  write = createToolUseStream(
    [
      {
        id: "write",
        name: "bash",
        input: { command: "printf approved > approved.txt", description: "Write an approval marker" },
      },
    ],
    "Written",
  );
  let requested!: () => void;
  const request = new Promise<void>((resolve) => {
    requested = resolve;
  });
  client.onServerRequest(async () => {
    requested();
    return new Promise(() => {});
  });
  await setGoal(client, threadId);
  await request;
  client.simulateClose();
  await expect(readFile(join(cwd, "approved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  const reconnected = createProtocolClient(server);
  clients.push(reconnected);
  let approvals = 0;
  reconnected.onServerRequest(async (req) => {
    expect(req.method).toBe("approval/request");
    await expect(readFile(join(cwd, "approved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    approvals++;
    return { method: "approval/request", result: { decision: "once" } };
  });
  await reconnected.initAndStartThread(cwd);
  await reconnected.request("thread/subscribe", { threadId });
  await reconnected.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  expect(approvals).toBe(1);
  expect(await readFile(join(cwd, "approved.txt"), "utf8")).toBe("approved");
});

test("disconnect and reconnect preserve the active goal without another resume command", async () => {
  let calls = 0;
  const slow = createSlowStream("Analyzing", 10);
  const complete = createGoalCompletionStream("Verified after reconnect");
  const { client, threadId, server, cwd } = await setup((...args) => (calls++ === 0 ? slow : complete)(...args));
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "agent/event" && n.params.event.type === "message_start");
  client.simulateClose();
  const reconnected = createProtocolClient(server);
  clients.push(reconnected);
  await reconnected.initAndStartThread(cwd);
  await reconnected.request("thread/subscribe", { threadId });
  const goal = ((await reconnected.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal;
  expect(goal?.status).toBe("active");
  await reconnected.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
});

test("goal questions survive disconnect and are answered after resubscription", async () => {
  const question = createToolUseStream(
    [
      {
        id: "question",
        name: "request_user_input",
        input: {
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Which option?",
              options: [{ label: "A", description: "Option A" }],
            },
          ],
        },
      },
    ],
    "Answer received",
  );
  const complete = createGoalCompletionStream("Answered and verified");
  let calls = 0;
  const { client, threadId, server, cwd } = await setup((...args) => (calls++ < 2 ? question : complete)(...args));
  let requested!: () => void;
  const request = new Promise<void>((resolve) => {
    requested = resolve;
  });
  client.onServerRequest(async () => {
    requested();
    return new Promise(() => {});
  });
  await setGoal(client, threadId);
  await request;
  client.simulateClose();
  const reconnected = createProtocolClient(server);
  clients.push(reconnected);
  let delivered = 0;
  reconnected.onServerRequest(async (req) => {
    expect(req.method).toBe("userInput/request");
    delivered++;
    return { method: "userInput/request", result: { answers: { choice: "A" } } };
  });
  await reconnected.initAndStartThread(cwd);
  await reconnected.request("thread/subscribe", { threadId });
  await reconnected.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  expect(delivered).toBe(1);
});

test("idle offline goals defer the next run and resume on reconnect without resetting usage", async () => {
  let release!: () => Promise<void>;
  let calls = 0;
  const text = createSimpleStream("Analysis complete; implementation remains");
  const complete = createGoalCompletionStream("Verified");
  let sampled!: () => void;
  const sampling = new Promise<void>((resolve) => {
    sampled = resolve;
  });
  const { client, threadId, server, cwd } = await setup((...args) => {
    if (calls++ > 0) return complete(...args);
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (e) => e.type === "done",
      (e) => ({ message: (e as Extract<ProviderEvent, { type: "done" }>).message }),
    );
    release = async () => {
      for await (const event of text(...args)) stream.push(event);
    };
    sampled();
    return stream;
  });
  await setGoal(client, threadId);
  await sampling;
  client.simulateClose();
  // Ensure elapsed-time settlement is observable even with millisecond clock resolution.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await release();
  // Observe the persisted settlement rather than racing a timeout against the provider.
  const ledger = join(cwd, ".diligent", "sessions", "goals", `${threadId}.jsonl`);
  let settled = false;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const content = await readFile(ledger, "utf8");
    const records = content
      .slice(0, content.lastIndexOf("\n"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    if (records.at(-1)?.goal?.activeTimeMs > 0) {
      settled = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(settled).toBe(true);
  expect(calls).toBe(1);
  const reconnected = createProtocolClient(server);
  clients.push(reconnected);
  await reconnected.initAndStartThread(cwd);
  await reconnected.request("thread/subscribe", { threadId });
  await reconnected.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  await reconnected.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.tokensUsed === 6);
  expect(((await reconnected.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal).toMatchObject({
    turnsUsed: 2,
    tokensUsed: 6,
  });
});

test("Stop pauses the goal between runs and rejects stale client changes", async () => {
  const { client, threadId } = await setup();
  const initial = await setGoal(client, threadId);
  await client.waitForNotification("turn/completed");
  await client.request("turn/interrupt", { threadId });
  const paused = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(paused.goal).toMatchObject({ status: "paused" });
  await expect(
    client.request("thread/goal/set", {
      threadId,
      action: "clear",
      expectedGoalId: initial.goal!.id,
      expectedRevision: initial.goal!.revision,
    }),
  ).rejects.toThrow("revision conflict");
  const cleared = (await client.request("thread/goal/set", {
    threadId,
    action: "clear",
    expectedGoalId: paused.goal!.id,
    expectedRevision: paused.goal!.revision,
  })) as ThreadGoalResponse;
  expect(cleared.goal).toBeNull();
  expect(cleared.sequence).toBeGreaterThan(paused.sequence);
});

test("a user follow-up can report an explicitly requested pause through the goal tool", async () => {
  const slow = createSlowStream("Working", 10);
  const pause = createToolUseStream(
    [
      {
        id: "pause",
        name: "update_goal",
        input: { status: "paused", evidence: "The user explicitly requested a pause" },
      },
    ],
    "Paused",
  );
  let calls = 0;
  const { client, threadId } = await setup((...args) => (calls++ === 0 ? slow : pause)(...args));
  await setGoal(client, threadId);
  await client.waitFor((n) => n.method === "agent/event" && n.params.event.type === "message_start");
  await client.request("turn/start", { threadId, message: "Pause this goal now" });
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "paused");
  expect(((await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse).goal).toMatchObject({
    status: "paused",
    reason: "The user explicitly requested a pause",
  });
});

test("pausing cancels unanswered questions and persists the paused state", async () => {
  const stream = createToolUseStream(
    [
      {
        id: "q",
        name: "request_user_input",
        input: {
          questions: [
            { id: "q", header: "Choice", question: "Which?", options: [{ label: "A", description: "Option A" }] },
          ],
        },
      },
    ],
    "Done",
  );
  const { client, threadId } = await setup(stream);
  let requested!: () => void;
  const pending = new Promise<void>((resolve) => {
    requested = resolve;
  });
  client.onServerRequest(async () => {
    requested();
    return await new Promise(() => {});
  });
  await setGoal(client, threadId);
  await pending;
  await client.request("turn/interrupt", { threadId });
  await client.waitForNotification("server/request/resolved");
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal?.status).toBe("paused");
});

test("ordinary user input takes priority without pausing the active goal", async () => {
  const stream = createToolUseStream(
    [
      {
        id: "q",
        name: "request_user_input",
        input: {
          questions: [
            { id: "q", header: "Choice", question: "Which?", options: [{ label: "A", description: "Option A" }] },
          ],
        },
      },
    ],
    "User request handled",
  );
  let calls = 0;
  const complete = createGoalCompletionStream("Follow-up verified");
  const { client, threadId } = await setup((...args) => (calls++ === 0 ? stream : complete)(...args));
  let requested!: () => void;
  const pending = new Promise<void>((resolve) => {
    requested = resolve;
  });
  client.onServerRequest(async () => {
    requested();
    return await new Promise(() => {});
  });
  await setGoal(client, threadId);
  await pending;
  await expect(client.request("turn/start", { threadId, message: "Work on this instead" })).resolves.toMatchObject({
    accepted: true,
  });
  await client.waitForNotification("turn/completed");
  const snapshot = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(snapshot.goal?.status).not.toBe("paused");
  await client.waitFor((n) => n.method === "thread/goal/updated" && n.params.goal?.status === "complete");
  const read = (await client.request("thread/read", { threadId })) as { items: Array<{ type: string }> };
  expect(read.items.filter((item) => item.type === "userMessage")).toHaveLength(1);
});

test("child completion wakes the goal and child usage remains attributed after the parent run ends", async () => {
  let releaseChild!: () => Promise<void>;
  let markChildStarted!: () => void;
  const childStarted = new Promise<void>((resolve) => {
    markChildStarted = resolve;
  });
  let rootCalls = 0;
  let childCalls = 0;
  const spawn = createToolUseStream(
    [{ id: "spawn", name: "spawn_agent", input: { message: "Inspect the implementation" } }],
    "Delegated",
  );
  const done = createGoalCompletionStream("Child inspection finished");
  const simple = createSimpleStream("Inspected");
  const { client, threadId } = await setup((...args) => {
    if (args[1].tools.some((tool) => "name" in tool && tool.name === "get_goal"))
      return (rootCalls++ < 2 ? spawn : done)(...args);
    childCalls++;
    const stream = new EventStream<ProviderEvent, ProviderResult>(
      (event) => event.type === "done",
      (event) => ({ message: (event as Extract<ProviderEvent, { type: "done" }>).message }),
    );
    releaseChild = async () => {
      for await (const event of simple(...args)) stream.push(event);
    };
    args[2].signal?.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")), {
      once: true,
    });
    markChildStarted();
    return stream;
  });
  await setGoal(client, threadId);
  await client.waitForNotification("turn/completed");
  await childStarted;
  expect(rootCalls).toBe(2);
  expect(childCalls).toBe(1);
  await releaseChild();
  await client.waitFor(
    (n) =>
      n.method === "thread/goal/updated" && n.params.goal?.status === "complete" && n.params.goal.tokensUsed === 10,
  );
  const result = (await client.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(result.goal).toMatchObject({ status: "complete", turnsUsed: 2, tokensUsed: 10 });
});

test("plan mode and shutdown pause goals and deleted threads remove the ledger", async () => {
  const { client, threadId, server, cwd } = await setup();
  await client.request("mode/set", { threadId, mode: "plan" });
  await expect(setGoal(client, threadId)).rejects.toThrow("plan mode");
  await client.request("mode/set", { threadId, mode: "default" });
  await setGoal(client, threadId);
  await server.shutdown();
  const ledgerPath = join(cwd, ".diligent", "sessions", "goals", `${threadId}.jsonl`);
  const records = (await readFile(ledgerPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records.at(-1).goal.status).toBe("paused");
  const restored = createTestServer({
    cwd,
    runtimeToolsConfig: {},
    runtimeConfigOverrides: { diligent: { goals: { enabled: true } } },
  });
  servers.push(restored);
  const restoredClient = createProtocolClient(restored);
  clients.push(restoredClient);
  await restoredClient.initAndStartThread(cwd);
  const snapshot = (await restoredClient.request("thread/goal/get", { threadId })) as ThreadGoalResponse;
  expect(snapshot.goal?.status).toBe("paused");
  expect(await restoredClient.request("thread/delete", { threadId })).toEqual({ deleted: true });
  await expect(readFile(ledgerPath)).rejects.toMatchObject({ code: "ENOENT" });
});
