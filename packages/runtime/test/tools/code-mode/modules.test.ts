// @summary Workspace module resolution, isolation, and read permissions in exec cells
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@diligent/core/tool-contract";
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

function runner(tools: Tool[] = [createReadTool()]) {
  const exec = applyCodeMode(tools, { codeMode: "only", session }).find((tool) => tool.name === "exec")!;
  return (code: string) =>
    exec.execute({ code }, { toolCallId: "exec-id", signal: new AbortController().signal, abort() {} });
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
