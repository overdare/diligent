import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool, type Tool, type ToolContext } from "@diligent/core/tool-contract";
import { RetainedResultSchema } from "@diligent/protocol";
import { z } from "zod";
import { sessionOutputStore } from "../../../src/infrastructure/session-results";
import { CodeModeSession } from "../../../src/tools/code-mode/session";
import { assembleModelTools } from "../../../src/tools/code-mode/tools";
import { createReadResultTool } from "../../../src/tools/read-result";

const dirs: string[] = [];
const sessions: CodeModeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tool = (name: string, execute: Tool["execute"]): Tool => ({
  name,
  description: name,
  parameters: z.object({}),
  execute,
});
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "discovery-results-"));
  dirs.push(dir);
  const session = new CodeModeSession({ cwd: dir, minYieldTimeMs: 1 });
  sessions.push(session);
  const store = sessionOutputStore(dir);
  const ctx: ToolContext = {
    sessionId: "session-a",
    toolCallId: "test",
    signal: new AbortController().signal,
    abort() {},
  };
  return { dir, session, store, ctx };
}
test.each([0, 65_535 - '{"padding":"'.length])(
  "streamed text stays intact across byte boundaries (padding: %i)",
  async (padding) => {
    const { ctx, store } = await setup();
    const marker = "\u{1f30d}";
    const text = JSON.stringify({ padding: "a".repeat(padding) + marker, last: 42 });
    const bytes = Buffer.from(text);
    const split = bytes.indexOf(Buffer.from(marker)) + 2;
    const source = (async function* () {
      yield bytes.subarray(0, split);
      yield bytes.subarray(split);
    })();
    const measure = tool("measure", async () => ({
      output: "status only",
      publicPayload: { source, mediaType: "application/json" },
    }));
    const result = await executeTool(
      new Map([[measure.name, measure]]),
      { type: "tool_call", id: "measure", name: "measure", input: {} },
      ctx,
      { outputStore: store, maxOutputBytes: 100_000 },
    );
    expect(result.output).toBe(text);
    const { ref } = RetainedResultSchema.parse(result.metadata?.retainedResult);
    expect(await store.results!.page(ctx.sessionId!, ref, { pointer: "/last" }, ctx.signal)).toEqual({
      value: 42,
      complete: true,
    });
  },
);

test("one invocation supports a bounded aggregate, a selected value and exact export", async () => {
  const { dir, session, ctx, store } = await setup();
  let count = 0;
  const block = "x".repeat(65_500);
  const length = 130;
  async function* source() {
    yield Buffer.from('{"items":[');
    for (let i = 0; i < length; i++) yield Buffer.from(`${i ? "," : ""}${JSON.stringify({ i, block })}`);
    yield Buffer.from("]}");
  }
  const tools = assembleModelTools(
    [
      tool("measure", async () => {
        count++;
        return { output: "samples", publicPayload: { source: source(), mediaType: "application/json" } };
      }),
      createReadResultTool(store.results!),
      tool("write", async () => ({ output: "" })),
    ],
    { session, codeMode: "on", outputStore: store },
  );
  const exec = tools.find((t) => t.name === "exec")!;
  const out = await exec.execute(
    {
      yield_time_ms: 120000,
      code: `const r=await tools.measure.result({});let last;for await(const x of r.items('/items'))last=x.i;await r.saveAs('output.json');return [r.ref,last];`,
    },
    ctx,
  );
  expect(out.output).toStartWith("Script completed\n");
  const [ref, last] = JSON.parse(out.output.split("\n")[1]);
  expect(last).toBe(length - 1);
  expect(count).toBe(1);
  const read = tools.find((t) => t.name === "read_result")!;
  expect(JSON.parse((await read.execute({ ref, pointer: "/items/129/i" }, ctx)).output).value).toBe(129);
  expect(JSON.parse(await readFile(join(dir, "output.json"), "utf8")).items[129].block).toBe(block);
  session.restoreToolHistory([]);
  await expect(read.execute({ ref }, ctx)).rejects.toThrow("result_unavailable");
}, 20000);

test("denied export leaves the result readable without creating the file", async () => {
  const { dir, session, ctx, store } = await setup();
  const catalog = assembleModelTools(
    [
      createReadResultTool(store.results!),
      tool("write", async () => ({ output: "" })),
      tool("sample", async () => ({ output: "original" })),
    ],
    {
      session,
      codeMode: "only",
      outputStore: store,
      host: { approveWithOutcome: async () => ({ decision: "reject", source: "user" }) },
    },
  );
  const result = await catalog
    .find((t) => t.name === "exec")!
    .execute(
      {
        code: `const r=await tools.sample.result({});try{await r.saveAs('denied.txt')}catch(e){text(e.message)};text(JSON.parse(await tools.read_result({ref:r.ref})).value)`,
        yield_time_ms: 1000,
      },
      ctx,
    );
  expect(result.output).toContain("Rejected by user");
  expect(result.output).toEndWith("\noriginal");
  expect(await Bun.file(join(dir, "denied.txt")).exists()).toBe(false);
});

test("a screenshot remains an image attachment; its reader accesses only the tool's text", async () => {
  const { session, ctx, store } = await setup();
  const shot = {
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data: "aW1hZ2U=" },
  };
  const tools = assembleModelTools(
    [
      createReadResultTool(store.results!),
      tool("screenshot", async () => ({ output: "Captured preview", outputImages: [shot] })),
    ],
    { session, codeMode: "on", outputStore: store },
  );
  const result = await tools
    .find((t) => t.name === "exec")!
    .execute(
      {
        code: `const r=await tools.screenshot.result({}); return [typeof r.chunks,JSON.parse(await tools.read_result({ref:r.ref})).value];`,
        yield_time_ms: 1000,
      },
      ctx,
    );
  expect(result.outputImages).toEqual([shot]);
  expect(result.output).toEndWith('["undefined","Captured preview"]');
});
