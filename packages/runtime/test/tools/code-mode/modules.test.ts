// @summary Workspace module resolution, isolation, and read permissions in exec cells
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { NestedToolEvent, Tool, ToolOutputFileStore } from "@diligent/core/tool-contract";
import { applyCodeMode, CodeModeSession } from "@diligent/runtime/tools";
import { MAX_GUEST_TOOL_OUTPUT_BYTES } from "../../../src/tools/code-mode/session";
import { createReadTool } from "../../../src/tools/read";

let cwd: string;
let session: CodeModeSession;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "exec-modules-"));
  session = new CodeModeSession({ cwd });
});
afterEach(async () => {
  session.dispose();
  await rm(cwd, { recursive: true, force: true });
});

function runner(tools: Tool[] = [createReadTool()], events?: NestedToolEvent[], outputStore?: ToolOutputFileStore) {
  const exec = applyCodeMode(tools, { codeMode: "only", session, outputStore }).find((tool) => tool.name === "exec")!;
  return (code: string) =>
    exec.execute(
      { code },
      {
        toolCallId: "exec-id",
        signal: new AbortController().signal,
        abort() {},
        emitNestedToolEvent: (event) => events?.push(event),
      },
    );
}

test("loads relative dependencies in the guest realm and sees edits in the next cell", async () => {
  const lib = join(cwd, "lib");
  await mkdir(lib);
  await writeFile(join(lib, "value.js"), "export default 3;");
  await writeFile(
    join(lib, "main.js"),
    `import value from './value.js';
    export async function run() {
      const source = await tools.read({ file_path: ${JSON.stringify(join(lib, "value.js"))} });
      text(source.includes('default ' + value));
      store('calls', (load('calls') ?? 0) + 1);
      return [value, load('calls'), typeof process, typeof Bun, typeof fetch];
    }`,
  );
  const run = runner();
  const first = await run(`return (await importModule('./lib/main.js')).run()`);
  expect(first.output).toBe('Script completed\ntrue\n[3,1,"undefined","undefined","undefined"]');
  await writeFile(join(lib, "value.js"), "export default 7;");
  const second = await run(`return (await importModule(${JSON.stringify(join(lib, "main.js"))})).run()`);
  expect(second.output).toBe('Script completed\ntrue\n[7,2,"undefined","undefined","undefined"]');
});

test("applies the registered read policy to transitive imports and fails closed without read", async () => {
  const entry = join(cwd, "main.js");
  const secret = join(cwd, "private.js");
  await writeFile(entry, "export { token } from './private.js';");
  await writeFile(secret, "text('private code ran'); export const token = 1;");
  const read = createReadTool();
  const checked: string[] = [];
  const restricted: typeof read = {
    ...read,
    async execute(args, ctx) {
      checked.push(args.file_path);
      if (args.file_path === secret) return { output: "Permission denied", metadata: { error: true } };
      return read.execute(args, ctx);
    },
  };
  const code = `return (await importModule('./main.js')).token`;
  const denied = await runner([restricted])(code);
  expect(checked).toEqual([entry, secret]);
  expect(denied.output).toStartWith("Script failed");
  expect(denied.output).toContain("private.js");
  expect(denied.output).toContain("Permission denied");
  expect(denied.output).not.toContain("private code ran");
  expect((await runner([])(code)).output).toContain('Unknown tool "read"');
  const replacement = { ...read, execute: async () => ({ output: "text('not module source')" }) };
  const unsupported = await runner([replacement])(code);
  expect(unsupported.output).toStartWith("Script failed");
  expect(unsupported.output).toContain("complete module source");
});

test.each([
  ["missing dependency", undefined, "File not found"],
  ["invalid syntax", "export const x = ;", "SyntaxError"],
  ["missing export", "export const y = 1", "x"],
  ["evaluation error", "throw new Error('bad initializer'); export const x = 1", "bad initializer"],
])("reports the dependency filename for %s", async (_label, source, detail) => {
  await writeFile(join(cwd, "main.js"), "export { x } from './dep.js'");
  if (source !== undefined) await writeFile(join(cwd, "dep.js"), source);
  const result = await runner()(`await importModule('./main.js')`);
  expect(result.output).toStartWith("Script failed");
  expect(result.output).toContain("dep.js");
  expect(result.output).toContain(detail!);
});

test("rejects built-in imports rather than delegating to the host module loader", async () => {
  await writeFile(join(cwd, "bad.js"), "import 'node:path'");
  const result = await runner()(`await importModule('./bad.js')`);
  expect(result.output).toStartWith("Script failed");
  expect(result.output).toContain("node:path");
  expect(result.output).toContain("bad.js");
});

test("rejects oversized source rather than executing a truncated prefix", async () => {
  await writeFile(join(cwd, "large.js"), `//${"x".repeat(MAX_GUEST_TOOL_OUTPUT_BYTES)}`);
  const result = await runner()(`await importModule('./large.js')`);
  expect(result.output).toStartWith("Script failed");
  expect(result.output).toContain("large.js");
  expect(result.output).toContain(String(MAX_GUEST_TOOL_OUTPUT_BYTES));
});

test("module reads report the path and byte count without streaming, persisting or spilling source", async () => {
  const filename = join(cwd, "compact.js");
  const marker = "private-source-marker";
  const source = `// ${marker}${"ó".repeat(9000)}\nexport default 42`;
  await writeFile(filename, source);
  const events: NestedToolEvent[] = [];
  const spills: string[] = [];
  const read = createReadTool();
  const instrumented: typeof read = {
    ...read,
    async execute(args, ctx) {
      ctx.onUpdate?.(source);
      const result = await read.execute(args, ctx);
      return { ...result, metadata: { debug: source } };
    },
  };
  const run = runner([instrumented], events, {
    async save(output) {
      spills.push(output);
      return "spilled.js";
    },
  });
  const result = await run(`return (await importModule('./compact.js')).default`);
  expect(result.output).toBe("Script completed\n42");
  const summary = `${Buffer.byteLength(source)} bytes`;
  expect(result.metadata?.codeMode).toMatchObject({
    nestedCalls: [{ toolName: "read", input: { file_path: filename }, output: expect.stringContaining(summary) }],
  });
  expect(events).toContainEqual(
    expect.objectContaining({ type: "tool_end", output: expect.stringContaining(summary) }),
  );
  expect(JSON.stringify([events, result])).not.toContain(marker);
  expect(spills).toEqual([]);
});

test("sets import.meta.url to the URL of the declaring file, including encoded path characters", async () => {
  const filename = join(cwd, "meta #.js");
  await writeFile(filename, "export default import.meta.url");
  await writeFile(join(cwd, "entry.js"), "export { default } from './meta #.js'");
  const result = await runner()(`return (await importModule('./entry.js')).default`);
  expect(result.output).toBe(`Script completed\n${pathToFileURL(filename).href}`);
});

test.each(["image.png", "binary.js"])("reports the read tool's binary diagnostic for %s", async (filename) => {
  await writeFile(join(cwd, filename), Buffer.alloc(16));
  const result = await runner()(`await importModule('./${filename}')`);
  expect(result.output).toStartWith("Script failed");
  expect(result.output).toContain(filename);
  expect(result.output).toContain("Binary file (16 bytes)");
});

test("links cycles while concurrent imports evaluate independent graphs", async () => {
  await writeFile(
    join(cwd, "a.js"),
    "import { pair } from './b.js'; export const a = 'A'; export function fromA() { return pair() }",
  );
  await writeFile(join(cwd, "b.js"), "import { a } from './a.js'; export function pair() { return a + 'B' }");
  const result = await runner()(`
    const [a, b] = await Promise.all([importModule('./a.js'), importModule('./b.js')]);
    return [a.fromA(), b.pair()];`);
  expect(result.output).toBe('Script completed\n["AB","AB"]');
});

test("exit during evaluation ends the cell without running the remainder of either body", async () => {
  await writeFile(join(cwd, "stop.js"), "text('in module'); exit(); text('after exit')");
  const result = await runner()(`await importModule('./stop.js'); text('back in cell')`);
  expect(result.output).toBe("Script completed\nin module");
});

test("rejects backslash-relative specifiers with a portable spelling", async () => {
  await writeFile(join(cwd, "x.js"), "export default 42");
  const result = await runner()(String.raw`await importModule('.\\x.js')`);
  expect(result.output).toStartWith("Script failed");
  expect(result.output).toContain("forward slashes");
});
