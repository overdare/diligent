// @summary App-server session e2e tests for persistence, resume, lookup, and list preview
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError, ProviderErrorType } from "@diligent/core/provider-contract";
import { DILIGENT_SERVER_NOTIFICATION_METHODS, type ThreadReadResponse } from "@diligent/protocol";
import type { StreamFunction } from "@diligent/runtime";
import { ensureDiligentDir } from "@diligent/runtime";
import { createSimpleStream, createSlowStream } from "./helpers/fake-stream";
import { createProtocolClient, type ProtocolTestClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

let tmpDir: string;
let client: ProtocolTestClient;

afterEach(async () => {
  client?.close();
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

describe("session-resume", () => {
  for (const operation of ["thread/start", "thread/resume"] as const) {
    test(`${operation} does not wait for unrelated session history`, async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-slow-history-"));
      const first = createProtocolClient(createTestServer({ cwd: tmpDir }));
      const threadId = await first.initAndStartThread(tmpDir);
      await first.sendTurnAndWait(threadId, "saved conversation");
      first.close();

      const paths = await ensureDiligentDir(tmpDir);
      const slowPath = join(paths.sessions, "unrelated.jsonl");
      await Bun.write(slowPath, "unreadable unrelated history");
      const entered = Promise.withResolvers<"unrelated history">();
      const released = Promise.withResolvers<void>();
      const file = Bun.file;
      const delayedFile = ((...args: Parameters<typeof Bun.file>) => {
        const source = file(...args);
        if (String(args[0]) !== slowPath) return source;
        return new Proxy(source, {
          get(target, key) {
            if (key === "text") {
              return async () => {
                entered.resolve("unrelated history");
                await released.promise;
                return target.text();
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }) as typeof Bun.file;
      const delayed = spyOn(Bun, "file").mockImplementation(delayedFile);

      client = createProtocolClient(createTestServer({ cwd: tmpDir }));
      const pending = client.request(operation, operation === "thread/resume" ? { threadId } : { cwd: tmpDir });
      try {
        const result = await Promise.race([pending, entered.promise]);
        expect(result).not.toBe("unrelated history");
        const activeId = (result as { threadId: string }).threadId;
        const history = (await client.request("thread/read", { threadId: activeId })) as ThreadReadResponse;
        if (operation === "thread/resume") {
          expect(
            history.items.some((item) => item.type === "userMessage" && item.message.content === "saved conversation"),
          ).toBe(true);
        } else {
          expect(activeId).not.toBe(threadId);
          expect(history.items).toEqual([]);
        }
      } finally {
        released.resolve();
        await pending;
        delayed.mockRestore();
      }
    });
  }

  test("thread/resume by threadId restores context", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-"));
    const streamFn = createSimpleStream("resumed ok");

    // First server instance: create thread and run a turn
    const server1 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    const client1 = createProtocolClient(server1);

    const threadId = await client1.initAndStartThread(tmpDir);
    await client1.sendTurnAndWait(threadId, "hello from first server");
    client1.close();

    // Second server instance: resume the thread
    const server2 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    client = createProtocolClient(server2);

    await client.request("initialize", {
      clientName: "test",
      clientVersion: "0.0.1",
      protocolVersion: 1,
    });

    const result = (await client.request("thread/resume", { threadId })) as {
      found: boolean;
      threadId?: string;
    };

    expect(result.found).toBe(true);
    expect(result.threadId).toBe(threadId);
    const snapshot = (await client.request("thread/read", { threadId })) as ThreadReadResponse;
    expect(snapshot.items).toContainEqual(
      expect.objectContaining({
        type: "userMessage",
        message: expect.objectContaining({ content: "hello from first server" }),
      }),
    );
  });

  test("thread/resume mostRecent returns latest thread", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-recent-"));
    const streamFn = createSimpleStream("ok");

    const server1 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    const client1 = createProtocolClient(server1);

    // Create two threads
    const threadId1 = await client1.initAndStartThread(tmpDir);
    await client1.sendTurnAndWait(threadId1, "first thread");

    const threadId2 = await client1.initAndStartThread(tmpDir);
    await client1.sendTurnAndWait(threadId2, "second thread");
    client1.close();

    // Resume mostRecent on new server
    const server2 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    client = createProtocolClient(server2);

    await client.request("initialize", {
      clientName: "test",
      clientVersion: "0.0.1",
      protocolVersion: 1,
    });

    const result = (await client.request("thread/resume", { mostRecent: true })) as {
      found: boolean;
      threadId?: string;
    };

    expect(result.found).toBe(true);
    expect(result.threadId).toBe(threadId2);
  });

  test("thread/resume mostRecent while that thread runs keeps the running runtime", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-busy-"));
    const server = createTestServer({ cwd: tmpDir, streamFunction: createSlowStream("slow reply", 20) });
    const owner = createProtocolClient(server);
    client = createProtocolClient(server);

    const threadId = await owner.initAndStartThread(tmpDir);
    await owner.request("turn/start", { threadId, message: "long running request" });
    await client.request("initialize", { clientName: "second", clientVersion: "0.0.1", protocolVersion: 1 });

    const resumed = (await client.request("thread/resume", { mostRecent: true })) as { threadId?: string };
    expect(resumed.threadId).toBe(threadId);
    await expect(client.request("turn/start", { threadId, message: "second loop" })).rejects.toThrow(
      "A turn is already running for this thread",
    );

    await owner.waitForNotification(DILIGENT_SERVER_NOTIFICATION_METHODS.TURN_COMPLETED);
    owner.close();
    const read = (await client.request("thread/read", { threadId })) as ThreadReadResponse;
    expect(read.items.filter((item) => item.type === "userMessage")).toHaveLength(1);
    expect(read.items.filter((item) => item.type === "agentMessage")).toHaveLength(1);
  });

  test("concurrent turn/start on a thread not yet loaded admits one turn", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-cold-"));
    const first = createProtocolClient(createTestServer({ cwd: tmpDir, streamFunction: createSimpleStream("ok") }));
    const threadId = await first.initAndStartThread(tmpDir);
    await first.sendTurnAndWait(threadId, "saved conversation");
    first.close();

    const server = createTestServer({ cwd: tmpDir, streamFunction: createSlowStream("slow reply", 20) });
    const a = createProtocolClient(server);
    client = createProtocolClient(server);
    for (const peer of [a, client]) {
      await peer.request("initialize", { clientName: "peer", clientVersion: "0.0.1", protocolVersion: 1 });
    }

    const outcomes = await Promise.allSettled([
      a.request("turn/start", { threadId, message: "from a" }),
      client.request("turn/start", { threadId, message: "from b" }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);

    await client.waitForNotification(DILIGENT_SERVER_NOTIFICATION_METHODS.TURN_COMPLETED);
    a.close();
    const read = (await client.request("thread/read", { threadId })) as ThreadReadResponse;
    expect(read.items.filter((item) => item.type === "userMessage")).toHaveLength(2);
  });

  test("thread/resume recovers an entry preceded by NUL padding", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-nul-"));
    const first = createProtocolClient(createTestServer({ cwd: tmpDir, streamFunction: createSimpleStream("ok") }));
    const threadId = await first.initAndStartThread(tmpDir);
    await first.sendTurnAndWait(threadId, "before padding");
    await first.sendTurnAndWait(threadId, "after padding");
    first.close();

    const paths = await ensureDiligentDir(tmpDir);
    const sessionPath = join(paths.sessions, `${threadId}.jsonl`);
    const lines = (await readFile(sessionPath, "utf8")).trimEnd().split("\n");
    const paddedIndex = lines.findIndex((line) => line.includes("after padding"));
    lines[paddedIndex] = `${"\u0000".repeat(64)}${lines[paddedIndex]}`;
    await writeFile(sessionPath, `${lines.join("\n")}\n`);

    client = createProtocolClient(createTestServer({ cwd: tmpDir, streamFunction: createSimpleStream("ok") }));
    await client.request("initialize", { clientName: "test", clientVersion: "0.0.1", protocolVersion: 1 });
    const result = (await client.request("thread/resume", { threadId })) as { found: boolean };
    expect(result.found).toBe(true);
    const read = (await client.request("thread/read", { threadId })) as ThreadReadResponse;
    expect(read.items.flatMap((item) => (item.type === "userMessage" ? [item.message.content] : []))).toEqual([
      "before padding",
      "after padding",
    ]);
  });

  test("thread/resume non-existent threadId returns found:false", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-404-"));

    const server = createTestServer({ cwd: tmpDir });
    client = createProtocolClient(server);

    await client.request("initialize", {
      clientName: "test",
      clientVersion: "0.0.1",
      protocolVersion: 1,
    });

    const result = (await client.request("thread/resume", {
      threadId: "99999999999999999-ffffff",
    })) as { found: boolean };

    expect(result.found).toBe(false);
  });

  test("thread/list includes firstUserMessage preview after turn", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-preview-"));

    const server = createTestServer({ cwd: tmpDir, streamFunction: createSimpleStream("ok") });
    client = createProtocolClient(server);

    const threadId = await client.initAndStartThread(tmpDir);
    await client.sendTurnAndWait(threadId, "my first message");

    const result = (await client.request("thread/list", { limit: 100 })) as {
      data: Array<{ id: string; firstUserMessage?: string }>;
    };

    const thread = result.data.find((t) => t.id === threadId);
    expect(thread).toBeTruthy();
    expect(thread!.firstUserMessage).toContain("my first message");
  });

  test("thread/read restores a failed turn's error at its transcript position after restart", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-resume-error-"));
    let calls = 0;
    const succeed = createSimpleStream("recovered");
    const streamFn: StreamFunction = (model, context, options) => {
      calls += 1;
      if (calls === 1) {
        throw new ProviderError("socket closed unexpectedly", {
          errorType: ProviderErrorType.Network,
          isRetryable: false,
        });
      }
      return succeed(model, context, options);
    };

    const server1 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    const client1 = createProtocolClient(server1);
    const threadId = await client1.initAndStartThread(tmpDir);
    const failedTurn = await client1.sendTurnAndWait(threadId, "first request");
    await client1.sendTurnAndWait(threadId, "second request");
    client1.close();

    const liveError = failedTurn.flatMap((notification) => {
      if (
        notification.method === DILIGENT_SERVER_NOTIFICATION_METHODS.AGENT_EVENT &&
        notification.params.event.type === "error"
      ) {
        return [notification.params.event.error];
      }
      return [];
    });
    expect(liveError).toHaveLength(1);
    expect(liveError[0]?.presentation?.recovery).toEqual({ kind: "retry" });

    const server2 = createTestServer({ cwd: tmpDir, streamFunction: streamFn });
    client = createProtocolClient(server2);
    await client.request("initialize", {
      clientName: "test",
      clientVersion: "0.0.1",
      protocolVersion: 1,
    });
    const read = (await client.request("thread/read", { threadId })) as ThreadReadResponse;

    expect(read.items.map((item) => item.type)).toEqual(["userMessage", "error", "userMessage", "agentMessage"]);
    const [firstUser, errorItem, secondUser] = read.items;
    if (firstUser?.type !== "userMessage" || errorItem?.type !== "error" || secondUser?.type !== "userMessage") {
      throw new Error("expected user, error, user ordering");
    }
    expect(errorItem.error.message).toBe("socket closed unexpectedly");
    expect(errorItem.error.presentation).toEqual(liveError[0]?.presentation);
    expect(errorItem.timestamp).toBeGreaterThanOrEqual(firstUser.timestamp ?? Number.POSITIVE_INFINITY);
    expect(errorItem.timestamp).toBeLessThanOrEqual(secondUser.timestamp ?? 0);
  });
});
