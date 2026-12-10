// @summary Tests for read tool file content retrieval with truncation
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolContext } from "@diligent/core/tool-contract";
import { executeTool, type Tool } from "@diligent/core/tool-contract";
import { toolOutputStore } from "@diligent/runtime/infrastructure";
import { applyCodeMode, type CodeModeResultMetadata, CodeModeSession, createReadTool } from "@diligent/runtime/tools";
import { z } from "zod";
import { CHUNK_BYTES, jsonSlice } from "../../src/tools/read-json-page";

function makeCtx(): ToolContext {
  return {
    toolCallId: "tc_test",
    signal: new AbortController().signal,
    abort: () => {},
  };
}

describe("read tool", () => {
  let tmpDir: string;
  const tool = createReadTool();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "read-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("reads file with line numbers", async () => {
    const filePath = join(tmpDir, "test.txt");
    await writeFile(filePath, "line one\nline two\nline three\n");

    const result = await tool.execute({ file_path: filePath }, makeCtx());
    expect(result.output).toContain("1\tline one");
    expect(result.output).toContain("2\tline two");
    expect(result.output).toContain("3\tline three");
    expect(result.render).toBeDefined();
    expect(result.render?.outputSummary).toBe("4 lines read");
    expect(result.render?.blocks[0]).toMatchObject({ type: "file", filePath });
    expect(result.truncateDirection).toBe("head");
  });

  test("reads with offset and limit", async () => {
    const filePath = join(tmpDir, "test.txt");
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
    await writeFile(filePath, lines);

    const result = await tool.execute({ file_path: filePath, offset: 10, limit: 5 }, makeCtx());
    expect(result.render?.outputSummary).toBe("5 lines read");
    expect(result.output).toContain("10\tline 10");
    expect(result.output).toContain("14\tline 14");
    expect(result.output).not.toContain("line 15");
  });

  test("bounds output when limit is omitted", async () => {
    const filePath = join(tmpDir, "big.txt");
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n");
    await writeFile(filePath, lines);

    const result = await tool.execute({ file_path: filePath }, makeCtx());
    // Should show truncation note
    expect(result.output).toContain("showing lines");
    expect(result.output).toContain("of 3000 total");
  });

  test("returns error for missing file", async () => {
    const result = await tool.execute({ file_path: join(tmpDir, "nonexistent.txt") }, makeCtx());
    expect(result.output).toContain("Error: File not found");
    expect(result.render?.blocks[0]).toMatchObject({ type: "text", title: "Output" });
    expect(result.metadata?.error).toBe(true);
  });

  test("returns error for relative file_path", async () => {
    const result = await tool.execute({ file_path: "relative.txt" }, makeCtx());
    expect(result.output).toContain("file_path must be absolute");
    expect(result.metadata?.error).toBe(true);
  });

  test("accepts absolute file_path", async () => {
    const filePath = join(tmpDir, "absolute.txt");
    await writeFile(filePath, "ok\n");
    const result = await tool.execute({ file_path: filePath }, makeCtx());
    expect(result.output).toContain("1\tok");
  });

  test("detects binary file by extension", async () => {
    const filePath = join(tmpDir, "image.png");
    await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const result = await tool.execute({ file_path: filePath }, makeCtx());
    expect(result.output).toContain("Binary file");
    expect(result.output).toContain("bytes");
  });

  test("detects binary file by content", async () => {
    const filePath = join(tmpDir, "mystery.dat");
    // Create a file with >30% null bytes
    const buf = Buffer.alloc(100);
    buf.fill(0, 0, 50); // 50 null bytes
    buf.fill(0x41, 50); // 50 'A' bytes
    await writeFile(filePath, buf);

    const result = await tool.execute({ file_path: filePath }, makeCtx());
    expect(result.output).toContain("Binary file");
  });

  test("reads empty file", async () => {
    const filePath = join(tmpDir, "empty.txt");
    await writeFile(filePath, "");

    const result = await tool.execute({ file_path: filePath }, makeCtx());
    expect(result.output).toContain("1\t");
  });

  test("UTF-8 cursor pages preserve a long line, even across a split code point", async () => {
    const file_path = join(tmpDir, "out.txt");
    const original = `${"x".repeat(16383)}\u{1f30d}${'"\\\t'.repeat(10000)}`;
    await writeFile(file_path, original);
    let text = "",
      cursor: string | undefined;
    do {
      const result = await tool.execute({ file_path, page: { format: "text", cursor } }, makeCtx());
      expect(result.metadata?.error).not.toBe(true);
      expect(Buffer.byteLength(result.output)).toBeLessThan(17 * 1024);
      const page = JSON.parse(result.output);
      text += page.value;
      cursor = page.cursor;
      expect(page.complete).toBe(cursor === undefined);
    } while (cursor);
    expect(text).toBe(original);
  });

  test("reads the entire selected array from a real executor spill without rerunning its producer", async () => {
    let calls = 0;
    const samples = Array.from({ length: 1400 }, (_, i) => ({ id: i, value: i * 3 }));
    const producer: Tool = {
      name: "measure",
      description: "Read measurements",
      parameters: z.object({}),
      async execute() {
        calls++;
        return { output: JSON.stringify({ padding: "x".repeat(9 * 1024 * 1024), "a/b": samples }) };
      },
    };
    const result = await executeTool(
      new Map([[producer.name, producer]]),
      { type: "tool_call", name: "measure", id: "m", input: {} },
      makeCtx(),
      { outputStore: toolOutputStore },
    );
    const file_path = result.metadata?.fullOutputPath;
    if (typeof file_path !== "string") throw Error("missing full output");
    const session = new CodeModeSession();
    try {
      const exec = applyCodeMode([tool], { codeMode: "on", session, outputStore: toolOutputStore }).find(
        (t) => t.name === "exec",
      )!;
      const output = await exec.execute(
        {
          code: `
        let count = 0, maximum = -1, cursor;
        do {
          const page = JSON.parse(await tools.read({file_path:${JSON.stringify(file_path)},page:{format:"json",pointer:"/a~1b",cursor}}));
          for (const child of page.value.children) {
            if (child.value.id !== count++) throw Error("Skipped or repeated item");
            maximum = Math.max(maximum,child.value.value);
          }
          cursor=page.cursor;
        } while (cursor);
        return [count,maximum];`,
        },
        makeCtx(),
      );
      expect(output.output).toBe("Script completed\n[1400,4197]");
      expect(calls).toBe(1);
      const metadata = output.metadata?.codeMode as CodeModeResultMetadata | undefined;
      if (!metadata) throw Error("Missing exec history");
      const records = metadata.nestedCalls;
      expect(records.length).toBeGreaterThan(1);
      for (const record of records) {
        expect(record.output).toMatch(/^Read file page \(\d+ bytes\)$/);
        expect(record.fullOutputPath).toBeUndefined();
      }
      const selected = await tool.execute(
        { file_path, page: { format: "json", pointer: "/a~1b/1399/value" } },
        makeCtx(),
      );
      expect(JSON.parse(selected.output)).toEqual({ value: 4197, complete: true });
    } finally {
      session.dispose();
      await rm(dirname(file_path), { recursive: true, force: true });
    }
  });

  test("rejects stale or mismatched cursors rather than continuing a different read", async () => {
    const file_path = join(tmpDir, "samples.json");
    const body = JSON.stringify({ a: Array(500).fill("x".repeat(100)), b: [5] });
    await writeFile(file_path, body);
    const query = { format: "json" as const, pointer: "/a" };
    const { cursor } = JSON.parse((await tool.execute({ file_path, page: query }, makeCtx())).output);
    expect(typeof cursor).toBe("string");
    const other = join(tmpDir, "other.json");
    await writeFile(other, body);
    for (const args of [
      { file_path: other, page: { ...query, cursor } },
      { file_path, page: { ...query, pointer: "/b", cursor } },
      { file_path, page: { ...query, cursor: `${cursor}x` } },
    ]) {
      expect((await tool.execute(args, makeCtx())).metadata?.error).toBe(true);
    }
    await writeFile(file_path, `${body} `);
    expect((await tool.execute({ file_path, page: { ...query, cursor } }, makeCtx())).metadata?.error).toBe(true);
  });

  test("oversized JSON values have a preview; text paging still reconstructs the original", async () => {
    const file_path = join(tmpDir, "long.json");
    const input = JSON.stringify({ s: "a".repeat(50_000) });
    await writeFile(file_path, input);
    const selected = JSON.parse(
      (await tool.execute({ file_path, page: { format: "json", pointer: "/s" } }, makeCtx())).output,
    );
    expect(selected.value.byteLength).toBe(50_002);
    expect(selected.value.preview).toStartWith('"aaaa');
    let text = "",
      cursor: string | undefined;
    do {
      const page = JSON.parse((await tool.execute({ file_path, page: { format: "text", cursor } }, makeCtx())).output);
      text += page.value;
      cursor = page.cursor;
    } while (cursor);
    expect(text).toBe(input);
  });

  test("resumes object pages at a byte offset without rereading the prefix or splitting escaped keys", async () => {
    const entries = Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`눈/~${i}`, `🌍 ${i}`]));
    const bytes = Buffer.from(
      JSON.stringify({ skip: "x".repeat(CHUNK_BYTES * 3), entries }, null, 1).replaceAll("눈", "\\uB208"),
    );
    let earliest = 0;
    const source = {
      length: bytes.length,
      async read(start: number, length: number) {
        if (start < earliest || length > CHUNK_BYTES) throw Error("Read outside the cursor window");
        return bytes.subarray(start, start + length);
      },
    };
    let page = await jsonSlice(source, "/entries", undefined, makeCtx().signal);
    const seen = [];
    for (;;) {
      seen.push(...JSON.parse(page.json).children);
      if (!page.next) break;
      expect(page.next.pos).toBeGreaterThan(earliest);
      earliest = page.next.pos;
      page = await jsonSlice(source, "/entries", page.next, makeCtx().signal);
    }
    expect(earliest).toBeGreaterThan(CHUNK_BYTES * 3);
    expect(seen).toEqual(Object.values(entries).map((value, i) => ({ pointer: `/entries/눈~1~0${i}`, value })));
  });

  test("preserves numeric source bytes and skips oversized keys, strings and numbers", async () => {
    const file_path = join(tmpDir, "scalars.json");
    const digits = "7".repeat(CHUNK_BYTES * 4);
    for (const raw of [digits, JSON.stringify("큰".repeat(CHUNK_BYTES)), `{"${digits}":${digits}}`]) {
      await writeFile(file_path, `{"skip":${raw},"keep":-0.100e+002}`);
      expect((await tool.execute({ file_path, page: { format: "json", pointer: "/keep" } }, makeCtx())).output).toBe(
        '{"value":-0.100e+002,"complete":true}',
      );
    }
    await writeFile(file_path, digits);
    const page = JSON.parse((await tool.execute({ file_path, page: { format: "json" } }, makeCtx())).output);
    expect(page.value.byteLength).toBe(digits.length);
    expect(page.value.preview).toBe(digits.slice(0, 512));
  });

  test("does not end a value on a quoted delimiter or an escaped quote across file blocks", async () => {
    const file_path = join(tmpDir, "delimiters.json");
    const key = 'a"b';
    const value = { nested: [{ text: '} ] \\"' }], last: true };
    for (const pad of [CHUNK_BYTES - 7, CHUNK_BYTES - 11]) {
      const input = JSON.stringify({ x: `${"x".repeat(pad)}🎁\\"]}`, [key]: value });
      await writeFile(file_path, input);
      const page = await tool.execute(
        { file_path, page: { format: "json", pointer: `/${key}/nested/0/text` } },
        makeCtx(),
      );
      expect(JSON.parse(page.output)).toEqual({ value: value.nested[0]!.text, complete: true });
    }
  });

  test("requires exactly one strict JSON value even if the requested part is valid", async () => {
    const file_path = join(tmpDir, "invalid.json");
    for (const input of [
      "",
      " \t",
      "1 2",
      "1,2",
      "01",
      "true:3",
      "0x10",
      "[1,]",
      '{"a":"\\x00"}',
      `{"a":0,"b":${"[".repeat(129)}0${"]".repeat(129)}}`,
      '{"a":1}[]',
      '{"a":1,"a":2}',
    ]) {
      await writeFile(file_path, input);
      const query = { format: "json" as const, ...(input === '{"a":1,"a":2}' ? { pointer: "/a" } : {}) };
      expect((await tool.execute({ file_path, page: query }, makeCtx())).metadata?.error).toBe(true);
    }
  });

  test("rejects malformed or binary input and does not report a partial JSON aggregate", async () => {
    const file_path = join(tmpDir, "out.txt");
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"samples":[1,2],"tail":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    for (const contents of ['{"samples":[1,2],"truncated":', invalidUtf8]) {
      await writeFile(file_path, contents);
      expect(
        (await tool.execute({ file_path, page: { format: "json", pointer: "/samples" } }, makeCtx())).metadata?.error,
      ).toBe(true);
    }
    await writeFile(file_path, Buffer.from([0, 0, 0, 1]));
    expect((await tool.execute({ file_path, page: { format: "text" } }, makeCtx())).metadata?.error).toBe(true);
    const image = join(tmpDir, "shot.png");
    await writeFile(image, "not a text result");
    expect((await tool.execute({ file_path: image, page: { format: "text" } }, makeCtx())).output).toContain(
      "read_image",
    );
  });
});
