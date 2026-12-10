// @summary Tests for code mode exec/exec_wait: tool exposure, nested dispatch, yielding, isolation, and termination
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  executeTool,
  type NestedToolEvent,
  type Tool,
  type ToolContext,
  type ToolOutputFileStore,
  type ToolRegistry,
  type ToolResult,
  type ToolRunScope,
  toToolInputSchema,
} from "@diligent/core/tool-contract";
import {
  applyCodeMode,
  type CodeModeResultMetadata,
  CodeModeSession,
  type CodeModeSessionOptions,
  MAX_FORWARDED_NESTED_IMAGES,
} from "@diligent/runtime/tools";
import { z } from "zod";
import { createBashTools } from "../../../src/tools/bash";
import { ShellProcessRegistry } from "../../../src/tools/shell-processes";

const sessions: CodeModeSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function makeTool(
  name: string,
  execute: (args: Record<string, unknown>) => Promise<ToolResult>,
  extra?: Partial<Tool>,
): Tool {
  return {
    name,
    description: `${name} tool`,
    parameters: z.object({ value: z.string().optional() }),
    execute: (args) => execute(args),
    ...extra,
  };
}

function makeCtx(
  toolCallId: string,
  events: NestedToolEvent[] = [],
  signal = new AbortController().signal,
): ToolContext {
  return { toolCallId, signal, abort: () => {}, emitNestedToolEvent: (event) => events.push(event) };
}

function setup(
  tools: Tool[],
  codeMode: "on" | "only" = "only",
  outputStore?: ToolOutputFileStore,
  options: CodeModeSessionOptions = {},
) {
  const session = new CodeModeSession(options);
  sessions.push(session);
  const exposed = applyCodeMode(tools, { codeMode, session, outputStore });
  const exec = exposed.find((tool) => tool.name === "exec")!;
  const execWait = exposed.find((tool) => tool.name === "exec_wait")!;
  return { exposed, exec, execWait };
}

test("a yielded cell cannot invoke a replaced implementation after tool refresh", async () => {
  const session = new CodeModeSession({ minYieldTimeMs: 1 });
  sessions.push(session);
  const ctx = makeCtx("refresh");
  ctx.runScope = { signal: ctx.signal, closing: ctx.signal, track: () => {} };
  const barrier = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const pause = makeTool("barrier", async () => {
    entered.resolve();
    await barrier.promise;
    return { output: "released" };
  });
  let calls = 0;
  function assemble() {
    const measure = makeTool("measure", async () => {
      calls++;
      return { output: "ran" };
    });
    return applyCodeMode([pause, measure], { session, codeMode: "on" });
  }
  const exec = assemble().find((t) => t.name === "exec")!;
  const pending = await exec.execute(
    { code: "const p=tools.barrier({});yield_control();await p;return tools.measure({})", yield_time_ms: 1000 },
    ctx,
  );
  await entered.promise;
  const wait = assemble().find((t) => t.name === "exec_wait")!;
  barrier.resolve();
  const done = await wait.execute({ cell_id: pending.output.match(/cell ID (\d+)/)![1], yield_time_ms: 1000 }, ctx);
  expect(done.output).toContain("no longer available");
  expect(calls).toBe(0);
});

describe("applyCodeMode exposure", () => {
  const echo = makeTool("echo", async () => ({ output: "" }));
  const plan = makeTool("plan", async () => ({ output: "" }));
  const providerWeb = makeTool("web_search", async () => ({ output: "" }), {
    modelExposure: { kind: "provider_builtin", capability: "web" } as Tool["modelExposure"],
  });

  test("off returns the tool list unchanged", () => {
    const tools = [echo, plan, { ...echo, name: "exec" }];
    expect(applyCodeMode(tools, { codeMode: "off", session: new CodeModeSession() })).toBe(tools);
  });

  test("only hides nested tools but keeps direct-only and provider-native tools", () => {
    const { exposed, exec } = setup([echo, plan, providerWeb, { ...echo, name: "exec_wait", exposure: "deferred" }]);
    expect(exposed.map((tool) => tool.name)).toEqual(["plan", "web_search", "exec", "exec_wait"]);
    expect(exec.description).toContain("declare const tools: { echo(args: {");
    expect(exec.description).not.toContain("plan(args");
  });

  test("on keeps every direct tool beside exec", () => {
    const { exposed } = setup([echo, plan, { ...echo, name: "exec", exposure: "deferred" }], "on");
    expect(exposed.map((tool) => tool.name)).toEqual(["echo", "plan", "exec", "exec_wait"]);
  });

  test.each(["on", "only"] as const)("skill stays direct and is not available inside exec in %s mode", async (mode) => {
    const skill = makeTool("skill", async () => ({ output: "skill content" }));
    const { exposed, exec } = setup([echo, skill], mode);
    expect(exposed.find((tool) => tool.name === "skill")).toBe(skill);
    expect(exec.description).toContain("`skill`");
    expect(exec.description).toContain("directly");
    const result = await exec.execute(
      { code: `text(typeof tools.skill); text(ALL_TOOLS.some(tool => tool.name === "skill"));` },
      makeCtx("call-skill"),
    );
    expect(result.output).toBe("Script completed\nundefined\nfalse");
  });
});

describe("exec", () => {
  test("runs nested tools, emits nested events, and records them for history", async () => {
    const metadata = {
      mcpResult: {
        content: [{ type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" }],
        _meta: { private: "private-value" },
      },
    };
    const echo = makeTool("echo", async (args) => ({ output: `echo:${args.value}`, metadata }));
    const { exec } = setup([echo]);
    const events: NestedToolEvent[] = [];

    const result = await exec.execute(
      { code: `const out = await tools.echo({ value: "a" });\ntext(out);` },
      makeCtx("call-1", events),
    );

    expect(result.output).toBe("Script completed\necho:a");
    expect(events.map((event) => `${event.type}:${event.toolCallId}`)).toEqual([
      "tool_start:call-1#1",
      "tool_end:call-1#1",
    ]);
    expect(result.metadata?.codeMode).toMatchObject({
      status: "completed",
      nestedCalls: [{ toolCallId: "call-1#1", toolName: "echo", input: { value: "a" }, output: "echo:a", metadata }],
    });
    expect(result.output).not.toContain("private-value");
  });

  test("rejects the guest promise for failed nested tools and reports script errors with line numbers", async () => {
    const fail = makeTool("fail", async () => ({ output: "boom", metadata: { error: true } }));
    const { exec } = setup([fail]);

    const caught = await exec.execute(
      {
        code: `try { await tools.fail({}); } catch (error) { text(error instanceof Error ? error.message : "not an Error"); }`,
      },
      makeCtx("call-1"),
    );
    expect(caught.output).toBe("Script completed\nfail failed: boom");

    const thrown = await exec.execute(
      { code: `text("before");\nthrow new TypeError("bad input");` },
      makeCtx("call-2"),
    );
    expect(thrown.metadata?.error).toBe(true);
    expect(thrown.output).toContain("Script failed\nbefore\nScript error:\nTypeError: bad input");
    expect(thrown.output).toContain("exec.js:2:");
  });

  test("reports guest syntax errors with line, column, source excerpt, and a template literal hint", async () => {
    const { exec } = setup([]);
    const rawNewline = await exec.execute(
      { code: `const n = 1;\ntext("python3 - <<'PY'\nimport json\nPY");` },
      makeCtx("call-1"),
    );
    expect(rawNewline.metadata?.error).toBe(true);
    expect(rawNewline.output).toContain("exec.js:2:6");
    expect(rawNewline.output).toContain(`  2 | text("python3 - <<'PY'\n    |      ^`);
    expect(rawNewline.output).toContain("template literal");

    const badObject = await exec.execute({ code: `const a = 1;\nlet x = {;\ntext(a);` }, makeCtx("call-2"));
    expect(badObject.output).toContain("exec.js:2:10");
    expect(badObject.output).toContain("  1 | const a = 1;\n  2 | let x = {;\n    |          ^");
    expect(badObject.output).not.toContain("template literal");
  });

  test("scripts receive complete nested output while only the exec result is truncated for the model", async () => {
    const items = Array.from({ length: 4_000 }, (_, index) => ({ index, label: `item-${index}` }));
    const bigJson = JSON.stringify({ items });
    const saved: string[] = [];
    const outputStore: ToolOutputFileStore = {
      save: async (output) => {
        saved.push(output);
        return `/tmp/full-output-${saved.length}.txt`;
      },
    };
    const list = makeTool("list", async () => ({ output: bigJson }));
    const { exec } = setup([list], "only", outputStore);
    const events: NestedToolEvent[] = [];
    const registry: ToolRegistry = new Map([[exec.name, exec]]);

    const result = await executeTool(
      registry,
      {
        type: "tool_call",
        id: "call-1",
        name: "exec",
        input: {
          code: `const data = JSON.parse(await tools.list({}));\ntext(data.items.length);\ntext(data.items.at(-1).label);\ntext("x".repeat(20000));`,
          max_output_tokens: 1_000,
        },
      },
      makeCtx("call-1", events),
      { outputStore },
    );

    expect(bigJson.length).toBeGreaterThan(50_000);
    expect(result.output).toStartWith("Script completed\n4000\nitem-3999\n");
    expect(result.metadata?.truncated).toBe(true);

    // History keeps a capped copy of the nested output and points at the complete one.
    const codeMode = result.metadata?.codeMode as CodeModeResultMetadata;
    const nested = codeMode.nestedCalls[0]!;
    expect(nested.output.length).toBeLessThan(bigJson.length);
    expect(saved).toContain(bigJson);
    expect(nested.fullOutputPath).toBe(`/tmp/full-output-${saved.indexOf(bigJson) + 1}.txt`);
    expect(nested.output).toContain(`full output at: ${nested.fullOutputPath}`);

    const end = events.find((event) => event.type === "tool_end");
    expect(end?.type === "tool_end" ? end.output : undefined).toBe(nested.output);
  });

  test("short nested outputs are persisted whole without saving a copy", async () => {
    const saved: string[] = [];
    const echo = makeTool("echo", async (args) => ({ output: `echo:${args.value}` }));
    const outputStore: ToolOutputFileStore = {
      save: async (output) => {
        saved.push(output);
        return "/tmp/unused.txt";
      },
    };
    const { exec } = setup([echo], "only", outputStore);
    const result = await exec.execute({ code: `text(await tools.echo({ value: "a" }));` }, makeCtx("call-1"));
    const codeMode = result.metadata?.codeMode as CodeModeResultMetadata;
    expect(codeMode.nestedCalls[0]).toMatchObject({ output: "echo:a" });
    expect(codeMode.nestedCalls[0]?.fullOutputPath).toBeUndefined();
    expect(saved).toEqual([]);
  });

  test("exposes no host globals to the guest", async () => {
    const { exec } = setup([]);
    const result = await exec.execute(
      { code: `text([typeof process, typeof require, typeof Bun, typeof fetch, typeof console].join(","));` },
      makeCtx("call-1"),
    );
    expect(result.output).toBe("Script completed\nundefined,undefined,undefined,undefined,undefined");
  });

  test("persists store() values across exec calls in the same session", async () => {
    const { exec } = setup([]);
    await exec.execute({ code: `store("answer", { n: 42 });` }, makeCtx("call-1"));
    const result = await exec.execute(
      { code: `text(load("answer").n); text(load("missing") === undefined);` },
      makeCtx("call-2"),
    );
    expect(result.output).toBe("Script completed\n42\ntrue");
  });

  test("runs tools without supportParallel one at a time even under Promise.all", async () => {
    let active = 0;
    let maxActive = 0;
    const slow = makeTool("slow", async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      // Real delay: guest calls arrive as cross-thread Worker messages, so overlap needs a genuine window.
      await Bun.sleep(10);
      active--;
      return { output: "ok" };
    });
    const { exec } = setup([slow]);
    await exec.execute(
      { code: `await Promise.all([tools.slow({}), tools.slow({}), tools.slow({})]);` },
      makeCtx("call-1"),
    );
    expect(maxActive).toBe(1);
  });
});

describe("exec guest builtins and error reporting", () => {
  test("image() accepts a data URL string or { image_url } and rejects other values", async () => {
    const { exec } = setup([]);
    const result = await exec.execute(
      {
        code: `image("data:image/png;base64,AAAA");\nimage({ image_url: "data:image/jpeg;base64,BBBB" });\ntry { image({ image_url: 5 }); } catch (e) { text(e.message); }\ntry { image(null); } catch (e) { text(e instanceof Error); }`,
      },
      makeCtx("call-1"),
    );
    expect(result.output).toBe("Script completed\nimage() expects a data: URL string or { image_url }\ntrue");
    expect(result.outputImages).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
    ]);
  });

  test("a returned value is appended as text, while undefined adds nothing", async () => {
    const { exec } = setup([]);
    const returned = await exec.execute({ code: `return { n: 0 };` }, makeCtx("call-1"));
    expect(returned.output).toBe('Script completed\n{"n":0}');
    const falsy = await exec.execute({ code: `return 0;` }, makeCtx("call-2"));
    expect(falsy.output).toBe("Script completed\n0");
    const none = await exec.execute({ code: `text("x"); return undefined;` }, makeCtx("call-3"));
    expect(none.output).toBe("Script completed\nx");
  });

  test("exit() completes without an error and drops later text", async () => {
    const { exec } = setup([]);
    const result = await exec.execute({ code: `text("a"); exit(); text("b");` }, makeCtx("call-1"));
    expect(result.output).toBe("Script completed\na");
    expect(result.metadata?.error).toBeUndefined();
  });

  test("store() publishes values to later cells", async () => {
    const { exec } = setup([]);
    await exec.execute({ code: `store("k", [1, "two"]);` }, makeCtx("call-1"));
    const result = await exec.execute({ code: `text(load("k"));` }, makeCtx("call-2"));
    expect(result.output).toBe('Script completed\n[1,"two"]');
  });

  test.each([
    ["an object with message but no name", `throw { message: "m" };`, "Error: m"],
    ["an object with name and message", `throw { name: "Custom", message: "m", stack: 7 };`, "Custom: m"],
    ["an object with an empty message", `throw { name: "Custom", message: "" };`, "Custom: "],
    ["an object without a message", `throw { code: 1 };`, '{"code":1}'],
    ["a string", `throw "plain";`, "plain"],
    ["a number", `throw 0;`, "0"],
    ["null", `throw null;`, "null"],
  ])("reports a thrown %s", async (_label, code, expected) => {
    const { exec } = setup([]);
    const result = await exec.execute({ code }, makeCtx("call-1"));
    expect(result.metadata?.error).toBe(true);
    expect(result.output).toBe(`Script failed\nScript error:\n${expected}`);
  });

  test("a thrown Error lists only exec.js stack frames under its header", async () => {
    const { exec } = setup([]);
    const result = await exec.execute(
      {
        code: `const e = new RangeError("r");\ne.stack = "RangeError: r\\n  at foo (exec.js:2:3)\\n  at bar (other.js:1:1)";\nthrow e;`,
      },
      makeCtx("call-1"),
    );
    expect(result.output).toBe("Script failed\nScript error:\nRangeError: r\n    at foo (exec.js:2:3)");
  });

  test("syntax error excerpts clip source lines longer than 160 characters", async () => {
    const { exec } = setup([]);
    const long = `const s = "${"x".repeat(200)}";`;
    const result = await exec.execute({ code: `${long}\nlet x = {;` }, makeCtx("call-1"));
    expect(result.metadata?.error).toBe(true);
    expect(result.output).toContain(`  1 | ${long.slice(0, 157)}...\n  2 | let x = {;`);
    expect(result.output).not.toContain("x".repeat(170));
  });
});

describe("exec_wait", () => {
  test.each([
    ["completion", `return "done";`, "Script completed\ndone"],
    ["failure", `throw "failed after resuming";`, "Script failed\nScript error:\nfailed after resuming"],
    [
      "yield_control()",
      `text("checkpoint"); yield_control(); await new Promise(() => {});`,
      "Script running with cell ID 1\ncheckpoint",
    ],
  ])("omitting yield_time_ms waits past the exec floor and returns at %s", async (_event, code, expected) => {
    const { exec, execWait } = setup([], "only", undefined, { minYieldTimeMs: 0 });
    const running = await exec.execute({ code }, makeCtx("start"));
    expect(running.output).toBe("Script running with cell ID 1");
    const waited = await execWait.execute({ cell_id: "1", max_tokens: 100 }, makeCtx("wait"));
    expect(waited.output).toBe(expected);
    expect(waited.maxOutputBytes).toBe(400);
  });

  test.each([
    ["omitted", undefined, 60, 60],
    ["oversized", 60_000, 60, 60],
    ["shorter", 30, 60_000, 30],
  ] as const)(
    "applies the wait deadline to a %s yield_time_ms",
    async (_label, requested, maxWaitTimeMs, expected) => {
      const { exec, execWait } = setup([], "only", undefined, { minYieldTimeMs: 0, maxWaitTimeMs });
      await exec.execute({ code: "await new Promise(() => {});" }, makeCtx("start"));
      const start = Date.now();
      const waited = await execWait.execute({ cell_id: "1", yield_time_ms: requested }, makeCtx("wait"));
      expect(waited.output).toBe("Script running with cell ID 1");
      expect(Date.now() - start).toBeGreaterThanOrEqual(expected);
    },
    2_000,
  );

  test("steering yields exec and exec_wait without losing the cell or its nested results", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ToolResult>();
    const slow = makeTool("slow", () => {
      started.resolve();
      return release.promise;
    });
    const { exec, execWait } = setup([slow]);
    const first = await exec.execute(
      { code: `text("working"); return await tools.slow({});`, yield_time_ms: 1_000 },
      { ...makeCtx("start"), steeringSignal: AbortSignal.abort() },
    );
    expect(first.output).toBe("Script running with cell ID 1");

    const steering = new AbortController();
    const run = makeRun();
    const pending = execWait.execute(
      { cell_id: "1", yield_time_ms: 1_000 },
      { ...makeRunCtx("wait", run), steeringSignal: steering.signal },
    );
    try {
      await started.promise;
      steering.abort();
      expect((await pending).output).toBe("Script running with cell ID 1\nworking");
    } finally {
      release.resolve({ output: "done" });
    }
    const completed = await execWait.execute({ cell_id: "1" }, makeRunCtx("resume", run));
    expect(completed.output).toBe("Script completed\ndone");
    expect((completed.metadata?.codeMode as CodeModeResultMetadata)?.nestedCalls).toMatchObject([
      { parentToolCallId: "wait", output: "done" },
    ]);
  }, 2_000);

  test("a cell finishing near the cap drains its aborted nested calls into its final result", async () => {
    const maxWaitTimeMs = 200;
    const clock = spyOn(Date, "now").mockReturnValue(0);
    const slow: Tool = {
      name: "slow",
      description: "Reports when cleanup is done",
      parameters: z.object({}),
      supportParallel: true,
      async execute(_args, ctx) {
        const cleanup = Promise.withResolvers<void>();
        ctx.signal.addEventListener("abort", () => {
          clock.mockReturnValue(maxWaitTimeMs);
          // Settle on the next host task, after the driver observes completion at its deadline.
          setImmediate(cleanup.resolve);
        });
        await cleanup.promise;
        return { output: "cleaned up" };
      },
    };
    const finish = makeTool(
      "finish",
      async () => {
        clock.mockReturnValue(maxWaitTimeMs - 1);
        return { output: "done" };
      },
      { supportParallel: true },
    );
    const { exec, execWait } = setup([slow, finish], "only", undefined, { minYieldTimeMs: 0, maxWaitTimeMs });
    try {
      await exec.execute({ code: "void tools.slow({}); return await tools.finish({});" }, makeCtx("start"));
      const completed = await execWait.execute({ cell_id: "1" }, makeRunCtx("wait", makeRun()));
      expect(completed.output).toBe("Script completed\ndone");
      expect((completed.metadata?.codeMode as CodeModeResultMetadata)?.nestedCalls).toMatchObject([
        { parentToolCallId: "wait", output: "done" },
        { parentToolCallId: "wait", output: "cleaned up" },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("interrupting the waiting tool batch terminates the cell without aborting the run", async () => {
    const { exec, execWait } = setup([], "only", undefined, { minYieldTimeMs: 0 });
    const run = makeRun();
    await exec.execute({ code: "await new Promise(() => {});" }, makeRunCtx("start", run));
    const batch = new AbortController();
    const pending = execWait.execute({ cell_id: "1" }, { ...makeRunCtx("wait", run), signal: batch.signal });
    batch.abort();
    expect((await pending).output).toBe("Script terminated");
    expect(run.scope.signal.aborted).toBe(false);
    expect((await execWait.execute({ cell_id: "1" }, makeCtx("again"))).metadata?.error).toBe(true);
  }, 2_000);

  test("a wait without a run scope returns at its cap even with a nested call in flight", async () => {
    const release = Promise.withResolvers<ToolResult>();
    const slow = makeTool("slow", () => release.promise);
    const { exec, execWait } = setup([slow], "only", undefined, { minYieldTimeMs: 0, maxWaitTimeMs: 200 });
    await exec.execute({ code: "return await tools.slow({});" }, makeCtx("start"));
    try {
      const running = await execWait.execute({ cell_id: "1" }, makeCtx("wait"));
      expect(running.output).toBe("Script running with cell ID 1");
    } finally {
      release.resolve({ output: "done" });
    }
    const completed = await execWait.execute({ cell_id: "1" }, makeCtx("again"));
    expect(completed.output).toBe("Script completed\ndone");
    expect((completed.metadata?.codeMode as CodeModeResultMetadata)?.nestedCalls[0]?.parentToolCallId).toBe("wait");
  }, 2_000);

  test("without a run scope, holds calls requested while detached and runs them under the next wait", async () => {
    const echo = makeTool("echo", async (args) => ({ output: `echo:${args.value}` }), { supportParallel: true });
    const { exec, execWait } = setup([echo]);

    const first = await exec.execute(
      {
        code: `text("early"); yield_control();\nawait new Promise((resolve) => setTimeout(resolve, 10));\ntext(await tools.echo({ value: "late" }));`,
      },
      makeCtx("call-1"),
    );
    expect(first.output).toBe("Script running with cell ID 1\nearly");

    // Real delay: the guest's own timer (in the Worker) must fire so the call is requested while detached.
    await Bun.sleep(50);
    const events: NestedToolEvent[] = [];
    const second = await execWait.execute({ cell_id: "1" }, makeCtx("call-2", events));
    expect(second.output).toBe("Script completed\necho:late");
    expect(events[0]).toMatchObject({ type: "tool_start", toolCallId: "call-2#1" });

    const closed = await execWait.execute({ cell_id: "1" }, makeCtx("call-3"));
    expect(closed.metadata?.error).toBe(true);
  });

  test("terminate stops a busy cell without taking the host down", async () => {
    const { exec, execWait } = setup([], "only", undefined, { minYieldTimeMs: 0 });
    const running = await exec.execute({ code: "while (true) {}", yield_time_ms: 50 }, makeCtx("call-1"));
    expect(running.output).toBe("Script running with cell ID 1");

    const terminated = await execWait.execute({ cell_id: "1", terminate: true }, makeCtx("call-2"));
    expect(terminated.output).toBe("Script terminated");

    // Real delay: Bun 1.3 crashed shortly after terminating a Worker blocked in vm.runInContext.
    await Bun.sleep(50);
    const next = await exec.execute({ code: `text("alive");`, yield_time_ms: 10_000 }, makeCtx("call-3"));
    expect(next.output).toBe("Script completed\nalive");
  });

  test("aborting the driving call terminates the cell", async () => {
    const { exec } = setup([]);
    const controller = new AbortController();
    const pending = exec.execute({ code: "await new Promise(() => {});" }, makeCtx("call-1", [], controller.signal));
    controller.abort();
    expect((await pending).output).toBe("Script terminated");
  });
});

describe("yield floor", () => {
  test("a short exec wait reports a running script at 30 seconds, not sooner", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(0);
    const tick = makeTool("tick", async ({ value }) => {
      clock.mockReturnValue(Number(value));
      return { output: "" };
    });
    try {
      const { exec } = setup([tick]);
      // Completing a nested call wakes the driver to check the elapsed time.
      const result = await exec.execute(
        {
          code: `await tools.tick({value: "29999"}); text("before deadline");
                 await tools.tick({value: "30000"}); await new Promise(() => {});`,
          yield_time_ms: 1_000,
        },
        makeCtx("start"),
      );
      expect(result.output).toBe("Script running with cell ID 1\nbefore deadline");
    } finally {
      clock.mockRestore();
    }
  }, 2_000);

  test("a requested yield below the floor still returns a script that finishes within the floor", async () => {
    const { exec } = setup([], "only", undefined, { minYieldTimeMs: 2_000 });
    const started = Date.now();
    // Real delay in the guest: the floor is a wall-clock contract, and the script must outlive the requested 1 ms.
    const result = await exec.execute(
      { code: `await new Promise((resolve) => setTimeout(resolve, 200));\ntext("done");`, yield_time_ms: 1 },
      makeCtx("call-1"),
    );
    expect(result.output).toBe("Script completed\ndone");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("an oversized exec yield returns a running cell at the session cap", async () => {
    const { exec } = setup([], "only", undefined, { minYieldTimeMs: 0, maxWaitTimeMs: 50 });
    const start = Date.now();
    const running = await exec.execute(
      { code: "await new Promise(() => {});", yield_time_ms: 60_000 },
      makeCtx("start"),
    );
    expect(running.output).toBe("Script running with cell ID 1");
    expect(Date.now() - start).toBeGreaterThanOrEqual(50);
  }, 2_000);

  test("a busy script is reported running only after the floor, and exec_wait applies the same floor", async () => {
    const { exec, execWait } = setup([], "only", undefined, { minYieldTimeMs: 300 });
    let started = Date.now();
    const running = await exec.execute({ code: "while (true) {}", yield_time_ms: 1 }, makeCtx("call-1"));
    expect(running.output).toBe("Script running with cell ID 1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);

    started = Date.now();
    const waited = await execWait.execute({ cell_id: "1", yield_time_ms: 1 }, makeCtx("call-2"));
    expect(waited.output).toBe("Script running with cell ID 1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);

    started = Date.now();
    const terminated = await execWait.execute({ cell_id: "1", terminate: true }, makeCtx("call-3"));
    expect(terminated.output).toBe("Script terminated");
    expect(Date.now() - started).toBeLessThan(300);
    // Real delay: Bun 1.3 crashed shortly after terminating a Worker blocked in vm.runInContext.
    await Bun.sleep(50);
  });

  test("yield_control() returns before the floor", async () => {
    const { exec } = setup([], "only", undefined, { minYieldTimeMs: 5_000 });
    const started = Date.now();
    const result = await exec.execute({ code: "yield_control();\nawait new Promise(() => {});" }, makeCtx("call-1"));
    expect(result.output).toBe("Script running with cell ID 1");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("nested tool images", () => {
  const image = (data: string) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data },
  });

  test("images returned by nested tools are attached to the exec result in call order", async () => {
    const shot = makeTool("shot", async (args) => ({
      output: `saved ${args.value}.png`,
      outputImages: [image(`png-${args.value}`)],
    }));
    const { exec } = setup([shot]);
    const result = await exec.execute(
      { code: `text(await tools.shot({ value: "a" }));\ntext(await tools.shot({ value: "b" }));` },
      makeCtx("call-1"),
    );
    expect(result.outputImages?.map((block) => block.source.data)).toEqual(["png-a", "png-b"]);
    expect(result.output).toBe(
      [
        "Script completed",
        "[image 1 attached from shot (call-1#1)]",
        "saved a.png",
        "[image 2 attached from shot (call-1#2)]",
        "saved b.png",
      ].join("\n"),
    );
  });

  test("images beyond the per-result limit are counted, not attached", async () => {
    const shot = makeTool("shot", async () => ({ output: "saved", outputImages: [image("png")] }));
    const { exec } = setup([shot]);
    const calls = MAX_FORWARDED_NESTED_IMAGES + 2;
    const result = await exec.execute(
      { code: `for (let i = 0; i < ${calls}; i++) await tools.shot({});` },
      makeCtx("call-1"),
    );
    expect(result.outputImages).toHaveLength(MAX_FORWARDED_NESTED_IMAGES);
    expect(result.output.split("\n").at(-1)).toBe(
      "[2 nested tool images not attached: the per-result image limit was reached; their tool outputs still name any saved files]",
    );
  });

  test("a failed nested call attaches no images", async () => {
    const broken = makeTool("broken", async () => ({
      output: "capture failed",
      outputImages: [image("partial")],
      metadata: { error: true },
    }));
    const { exec } = setup([broken]);
    const result = await exec.execute({ code: `try { await tools.broken({}); } catch {}` }, makeCtx("call-1"));
    expect(result.outputImages).toBeUndefined();
  });
});

/** A fake agent run: what the core loop hands each tool call as `ctx.runScope`. */
interface FakeRun {
  scope: ToolRunScope;
  abort: () => void;
  close: () => Promise<void>;
}

function makeRun(): FakeRun {
  const abort = new AbortController();
  const closing = new AbortController();
  const tracked: Promise<unknown>[] = [];
  return {
    scope: {
      signal: abort.signal,
      closing: closing.signal,
      track: (work) => {
        tracked.push(work);
      },
    },
    abort: () => abort.abort(),
    close: async () => {
      closing.abort();
      await Promise.allSettled(tracked);
    },
  };
}

function makeRunCtx(toolCallId: string, run: FakeRun, events: NestedToolEvent[] = []): ToolContext {
  return { ...makeCtx(toolCallId, events, run.scope.signal), runScope: run.scope };
}

describe("background dispatch", () => {
  test("a yielded cell keeps making nested calls without a wait, attributed to its last driver", async () => {
    const called = Promise.withResolvers<void>();
    const echo = makeTool("echo", async (args) => {
      called.resolve();
      return { output: `echo:${args.value}` };
    });
    const { exec, execWait } = setup([echo]);
    const run = makeRun();
    const events: NestedToolEvent[] = [];

    const first = await exec.execute(
      { code: `yield_control();\ntext(await tools.echo({ value: "bg" }));` },
      makeRunCtx("call-1", run, events),
    );
    expect(first.output).toBe("Script running with cell ID 1");
    await called.promise;
    await run.close();
    expect(events.map((event) => `${event.type}:${event.toolCallId}`)).toEqual([
      "tool_start:call-1#1",
      "tool_end:call-1#1",
    ]);

    const second = await execWait.execute({ cell_id: "1" }, makeRunCtx("call-2", makeRun()));
    expect(second.output).toBe("Script completed\necho:bg");
    expect((second.metadata?.codeMode as CodeModeResultMetadata)?.nestedCalls).toMatchObject([
      { toolCallId: "call-1#1", parentToolCallId: "call-1", output: "echo:bg" },
    ]);
  });

  test("yield_time_ms returns on time while a nested call is still running", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = makeTool("slow", async () => {
      started.resolve();
      await release.promise;
      return { output: "slow-done" };
    });
    const { exec, execWait } = setup([slow], "only", undefined, { minYieldTimeMs: 0 });
    const run = makeRun();

    const pending = exec.execute({ code: `text(await tools.slow({}));`, yield_time_ms: 50 }, makeRunCtx("call-1", run));
    await started.promise;
    expect((await pending).output).toBe("Script running with cell ID 1");

    release.resolve();
    await run.close();
    const waited = await execWait.execute({ cell_id: "1", yield_time_ms: 10_000 }, makeRunCtx("call-2", makeRun()));
    expect(waited.output).toBe("Script completed\nslow-done");
  });

  test("calls requested after the run closes wait for the next driver", async () => {
    const calls: unknown[] = [];
    const echo = makeTool("echo", async (args) => {
      calls.push(args.value);
      return { output: `echo:${args.value}` };
    });
    const { exec, execWait } = setup([echo]);
    const run = makeRun();
    await exec.execute(
      {
        code: `yield_control();\nawait new Promise((resolve) => setTimeout(resolve, 20));\ntext(await tools.echo({ value: "late" }));`,
      },
      makeRunCtx("call-1", run),
    );
    await run.close();
    // Real delay: the guest's own timer (in the Worker) must fire so the call is requested after the run closed.
    await Bun.sleep(60);
    expect(calls).toEqual([]);

    const events: NestedToolEvent[] = [];
    const waited = await execWait.execute({ cell_id: "1" }, makeRunCtx("call-2", makeRun(), events));
    expect(waited.output).toBe("Script completed\necho:late");
    expect(events[0]).toMatchObject({ type: "tool_start", toolCallId: "call-2#1" });
  });

  test("aborting the run terminates a yielded cell", async () => {
    const { exec, execWait } = setup([]);
    const run = makeRun();
    await exec.execute({ code: "yield_control();\nawait new Promise(() => {});" }, makeRunCtx("call-1", run));
    run.abort();
    const waited = await execWait.execute({ cell_id: "1" }, makeCtx("call-2"));
    expect(waited.output).toBe("Script terminated");
  });

  test.each([
    ["on", "eager", false, false],
    ["on", "deferred", false, false],
    ["only", "deferred", false, false],
    ["on", "deferred", true, false],
    ["only", "deferred", true, false],
    ["on", "deferred", false, true],
    ["only", "deferred", false, true],
    ["on", "deferred", true, true],
    ["only", "deferred", true, true],
  ] as const)(
    "%s: %s direct calls respect the background session gate (nested parallel=%p, direct parallel=%p)",
    async (mode, exposure, nestedParallel, directParallel) => {
      const order: string[] = [];
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const edit = makeTool(
        "edit",
        async () => {
          order.push("script start");
          started.resolve();
          await release.promise;
          order.push("script end");
          return { output: "ok" };
        },
        { supportParallel: nestedParallel },
      );
      const directEdit = makeTool(
        "direct_edit",
        async () => {
          order.push("direct");
          return { output: "ok" };
        },
        { exposure, supportParallel: directParallel },
      );
      const { exposed, exec } = setup([edit, directEdit], mode);
      const run = makeRun();
      await exec.execute({ code: `yield_control();\nawait tools.edit({});` }, makeRunCtx("call-1", run));
      await started.promise;
      const direct = exposed.find((tool) => tool.name === directEdit.name)!.execute({}, makeCtx("call-2"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await direct;
      await run.close();
      if (nestedParallel && directParallel) {
        expect(order).toEqual(["script start", "direct", "script end"]);
      } else {
        expect(order).toEqual(["script start", "script end", "direct"]);
      }
    },
  );

  test("an aborted direct call stops waiting without blocking later calls", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const edit = makeTool("edit", async (args) => {
      if (args.value === "script") {
        started.resolve();
        await release.promise;
      }
      return { output: `edited:${args.value}` };
    });
    const { exposed, exec } = setup([edit], "on");
    const directEdit = exposed.find((tool) => tool.name === "edit")!;
    const registry: ToolRegistry = new Map([[directEdit.name, directEdit]]);
    const run = makeRun();
    await exec.execute({ code: `yield_control();\nawait tools.edit({ value: "script" });` }, makeRunCtx("call-1", run));
    await started.promise;

    const controller = new AbortController();
    const abandoned = executeTool(
      registry,
      { type: "tool_call", id: "call-2", name: "edit", input: { value: "abandoned" } },
      makeCtx("call-2", [], controller.signal),
    );
    const next = executeTool(
      registry,
      { type: "tool_call", id: "call-3", name: "edit", input: { value: "next" } },
      makeCtx("call-3"),
    );
    controller.abort();
    expect((await abandoned).metadata?.error).toBe(true);

    release.resolve();
    expect((await next).output).toBe("edited:next");
    await run.close();
  });
});

describe.if(process.platform !== "win32")("nested bash", () => {
  test("a foreground output budget does not truncate the script's copy", async () => {
    const registry = new ShellProcessRegistry();
    try {
      const { exec } = setup(createBashTools(process.cwd(), undefined, registry));
      const result = await exec.execute(
        { code: `return await tools.bash({command: "printf nested-output", max_output_tokens: 1});` },
        makeCtx("nested"),
      );
      expect(result.output).toBe("Script completed\nnested-output");
    } finally {
      await registry.dispose();
    }
  });

  test.each([
    ["tty", { tty: true }],
    ["interactive", { interactive: true }],
    ["yield_time_ms", { yield_time_ms: 0 }],
  ] as const)("rejects %s inside exec while direct bash keeps it", async (key, extra) => {
    const registry = new ShellProcessRegistry();
    try {
      const { exposed, exec } = setup(createBashTools(process.cwd(), undefined, registry), "on");
      const args = JSON.stringify({ command: "printf nested-ran", ...extra });
      const result = await exec.execute(
        { code: `try { text(await tools.bash(${args})); } catch (error) { text(error.message); }` },
        makeCtx("call-1"),
      );

      expect(result.output).toContain(`Unrecognized key: "${key}"`);
      expect(result.output).not.toContain("nested-ran");
      const direct = exposed.find((tool) => tool.name === "bash")!;
      const schema = toToolInputSchema(direct);
      const branches = (schema.anyOf ?? [schema]) as (typeof schema)[];
      const directBranch = branches.find((branch) => Object.hasOwn(branch.properties as object, key));
      expect(directBranch?.properties).toHaveProperty(key);
      if (key === "interactive") expect(directBranch?.properties).not.toHaveProperty("yield_time_ms");
    } finally {
      await registry.dispose();
    }
  });

  test.each([true, false])("only permits a direct private terminal with bash_wait enabled: %s", async (canYield) => {
    const registry = new ShellProcessRegistry();
    try {
      const tools = createBashTools(process.cwd(), undefined, registry);
      const { exposed } = setup(canYield ? tools : tools.slice(0, 1));
      const direct = exposed.find((tool) => tool.name === "bash")!;
      const schema = toToolInputSchema(direct);
      const branches = canYield ? (schema.anyOf as (typeof schema)[]) : [schema];
      const privateBranch = branches.find((branch) => Object.hasOwn(branch.properties as object, "interactive"));
      expect(privateBranch?.properties).toHaveProperty("interactive");
      expect(privateBranch?.properties).not.toHaveProperty("yield_time_ms");
      const allowed = await executeTool(
        new Map([[direct.name, direct]]),
        {
          type: "tool_call",
          id: "standalone",
          name: "bash",
          input: { command: "echo not-run", interactive: true },
        },
        makeCtx("standalone"),
      );
      expect(allowed.output).toContain("no client that supports private terminal input");
      for (const input of [
        { command: "echo not-run" },
        { command: "echo not-run", interactive: true, yield_time_ms: 0 },
      ]) {
        const result = await executeTool(
          new Map([[direct.name, direct]]),
          { type: "tool_call", id: "rejected", name: "bash", input },
          makeCtx("rejected"),
        );
        expect(result.metadata?.error).toBe(true);
        expect(result.output).not.toContain("no client");
      }
    } finally {
      await registry.dispose();
    }
  });
});
