// @summary Retained public data survives restart, is branch scoped, and is not duplicated into history
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel } from "@diligent/core/model-registry";
import type { ThreadReadResponse } from "@diligent/protocol";
import { z } from "zod";
import { createToolRoundsStream, createToolUseStream } from "./helpers/fake-stream";
import { createProtocolClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

test("a direct result retains its last value across restart without rerunning or leaking the full document", async () => {
  const dir = await mkdtemp(join(tmpdir(), "result-read-e2e-"));
  let calls = 0;
  const original = JSON.stringify({ first: "visible marker", padding: "x".repeat(68591), last: "final value" });
  let request: { name: string; id: string; input: Record<string, unknown> } = {
    name: "measure",
    id: "collect",
    input: {},
  };
  const create = () =>
    createProtocolClient(
      createTestServer({
        cwd: dir,
        runtimeToolsConfig: { codeMode: "off" },
        bundledToolProviders: [
          {
            id: "measurement",
            createTools: () => [
              {
                name: "measure",
                description: "Read measurement",
                parameters: z.object({}),
                execute: async () => {
                  calls++;
                  return { output: original, metadata: { result: original } };
                },
              },
            ],
          },
        ],
        streamFunction(model, context, options) {
          return createToolUseStream(context.messages.at(-1)?.role === "user" ? [request] : [], "done")(
            model,
            context,
            options,
          );
        },
      }),
    );
  let client = create();
  async function inspect(threadId: string, ref: string, pointer: string) {
    request = { name: "read_result", id: crypto.randomUUID(), input: { ref, pointer } };
    const events = await client.sendTurnAndWait(threadId, "Inspect the retained measurement");
    for (const event of events) {
      if (
        event.method === "agent/event" &&
        event.params.event.type === "tool_end" &&
        event.params.event.toolCallId === request.id
      ) {
        return event.params.event;
      }
    }
    throw new Error("Missing read_result response");
  }
  try {
    const threadId = await client.initAndStartThread(dir);
    const events = await client.sendTurnAndWait(threadId, "measure");
    const read = (await client.request("thread/read", { threadId })) as ThreadReadResponse;
    const item = read.items.findLast((i) => i.type === "toolCall" && i.toolCallId === "collect");
    if (item?.type !== "toolCall" || !item.metadata?.retainedResult) throw Error("No retained measurement");
    const { ref, byteLength } = item.metadata.retainedResult;
    expect(byteLength).toBe(Buffer.byteLength(original));
    const live = events.flatMap((n) => {
      if (n.method === "agent/event" && n.params.event.type === "tool_end" && n.params.event.toolCallId === "collect")
        return [n.params.event.metadata?.retainedResult];
      return [];
    });
    expect(live).toEqual([item.metadata.retainedResult]);
    expect(item.output).toContain("visible marker");
    expect(JSON.stringify([events, read])).not.toContain("x".repeat(8192));
    const last = await inspect(threadId, ref, "/last");
    expect(last.isError).toBe(false);
    expect(JSON.parse(last.output)).toMatchObject({ complete: true, value: "final value" });
    client.close();
    client = create();
    const other = await client.initAndStartThread(dir);
    const denied = await inspect(other, ref, "/last");
    expect(denied.isError).toBe(true);
    expect(denied.output).toContain("result_unavailable");
    await client.request("thread/resume", { threadId });
    const first = await inspect(threadId, ref, "/first");
    expect(first.isError).toBe(false);
    expect(JSON.parse(first.output)).toMatchObject({ complete: true, value: "visible marker" });
    expect(calls).toBe(1);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a delivered search page enables a 67 KiB nested call and is restored on the same thread only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "discovered-results-e2e-"));
  let calls = 0;
  const invoke = {
    name: "exec",
    id: "read",
    input: {
      code: `if(!ALL_TOOLS.some(t=>t.name==='measurement'))return 'unavailable';return JSON.parse(await tools.measurement({})).last;`,
    },
  };
  function open(search: boolean) {
    const rounds = [[{ name: "tool_search", id: "search", input: { query: "measurement", limit: 1 } }], [invoke]];
    const first = createToolRoundsStream(rounds, "done");
    return createProtocolClient(
      createTestServer({
        cwd: dir,
        runtimeToolsConfig: { codeMode: "on" },
        runtimeConfigOverrides: { model: resolveModel({ provider: "openai", modelId: "gpt-6.1-sol" }) },
        toolSearchPolicy: { coreTools: new Set(["read_result"]), groups: [] },
        bundledToolProviders: [
          {
            id: "measurements",
            createTools: () => [
              {
                name: "measurement",
                parameters: z.object({}),
                description: "measurement samples",
                execute: async () => {
                  calls++;
                  return { output: JSON.stringify({ body: "x".repeat(68591), last: 72 }) };
                },
              },
            ],
          },
        ],
        streamFunction(model, context, options) {
          if (search) return first(model, context, options);
          return createToolUseStream(context.messages.at(-1)?.role === "user" ? [invoke] : [], "done")(
            model,
            context,
            options,
          );
        },
      }),
    );
  }
  let c = open(true);
  const run = async (threadId: string) => {
    const ns = await c.sendTurnAndWait(threadId, "inspect");
    return ns.flatMap((n) => {
      if (n.method === "agent/event" && n.params.event.type === "tool_end" && n.params.event.toolName === "exec")
        return [n.params.event.output];
      return [];
    });
  };
  try {
    const id = await c.initAndStartThread(dir);
    expect(await run(id)).toContain("Script completed\n72");
    c.close();
    c = open(false);
    const other = await c.initAndStartThread(dir);
    await c.request("thread/resume", { threadId: id });
    expect(await run(id)).toContain("Script completed\n72");
    expect(await run(other)).toContain("Script completed\nunavailable");
    expect(calls).toBe(2);
  } finally {
    c.close();
    await rm(dir, { recursive: true, force: true });
  }
});
