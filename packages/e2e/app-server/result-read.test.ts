// @summary Retained public data survives restart, is branch scoped, and is not duplicated into history
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadReadResponse } from "@diligent/protocol";
import { z } from "zod";
import { createToolUseStream } from "./helpers/fake-stream";
import { createProtocolClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

test.each(["off", "on"] as const)(
  "retained data survives restart without duplication or reruns (code mode %s)",
  async (codeMode) => {
    const dir = await mkdtemp(join(tmpdir(), "result-read-e2e-"));
    let calls = 0;
    const original = JSON.stringify({ first: "visible marker", padding: "x".repeat(68591), last: "final value" });
    let request: { name: string; id: string; input: Record<string, unknown> } = {
      name: "measure",
      id: "collect",
      input: {},
    };
    if (codeMode === "on")
      request = { name: "exec", id: "collect", input: { code: "return (await tools.measure.result({})).ref" } };
    const create = () =>
      createProtocolClient(
        createTestServer({
          cwd: dir,
          runtimeToolsConfig: { codeMode },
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
      const item = read.items.findLast((i) => i.type === "toolCall" && i.toolName === "measure");
      if (item?.type !== "toolCall" || !item.metadata?.retainedResult) throw Error("No retained measurement");
      const { ref, byteLength } = item.metadata.retainedResult;
      expect(byteLength).toBe(Buffer.byteLength(original));
      const live = events.flatMap((n) => {
        if (n.method === "agent/event" && n.params.event.type === "tool_end" && n.params.event.toolName === "measure")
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
  },
);
