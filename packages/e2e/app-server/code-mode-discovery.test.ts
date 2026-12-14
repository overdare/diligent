// @summary Deferred tool discovery reaches new code-mode cells and survives session resume
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel } from "@diligent/core/model-registry";
import { z } from "zod";
import { createToolRoundsStream, createToolUseStream } from "./helpers/fake-stream";
import { createProtocolClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

test.each(["on", "only"] as const)(
  "a delivered search page enables nested calls in %s mode on the same thread only",
  async (codeMode) => {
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
      const rounds = [
        [{ ...invoke, id: "before-search" }],
        [{ name: "tool_search", id: "search", input: { query: "measurement", limit: 1 } }],
        [invoke],
      ];
      const first = createToolRoundsStream(rounds, "done");
      return createProtocolClient(
        createTestServer({
          cwd: dir,
          runtimeToolsConfig: { codeMode },
          runtimeConfigOverrides: { model: resolveModel({ provider: "openai", modelId: "gpt-6.1-sol" }) },
          toolSearchPolicy: { coreTools: new Set<string>(), groups: [] },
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
      expect(await run(id)).toEqual(["Script completed\nunavailable", "Script completed\n72"]);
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
  },
);
