// @summary Exercises retained public payloads through the runtime store's reader and export boundaries
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResultStore, type ResultStore } from "../../src/infrastructure/result-store";

const signal = new AbortController().signal;
let dir: string;
let root: string;
let store: ResultStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "diligent-result-"));
  root = join(dir, "store");
  store = createResultStore(root);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("retains exact UTF-8 text, scopes access by session, and exports once without clobber", async () => {
  const original = "measurement \u{1f30d}\n".repeat(12_000);
  const bytes = Buffer.from(original);
  async function* source() {
    yield bytes.subarray(0, 17);
    yield bytes.subarray(17);
  }
  const descriptor = await store.retain("../one", source(), "text/plain", signal, "partial");
  expect(descriptor.byteLength).toBe(bytes.length);
  expect(descriptor.sourceCompleteness).toBe("partial");
  const reopened = createResultStore(root);
  const { ref } = descriptor;
  await expect(reopened.page("two", ref, {}, signal)).rejects.toThrow("result_unavailable");
  expect((await reopened.page("../one", ref, {}, signal)).complete).toBe(false);
  let cursor: string | undefined;
  const pages: string[] = [];
  do {
    const page = await reopened.page("../one", ref, { cursor }, signal);
    pages.push(page.value as string);
    cursor = page.cursor;
  } while (cursor);
  expect(pages.join("")).toBe(original);
  await reopened.exportTo("../one", ref, dir, "out/measurements.txt", signal);
  expect(await readFile(join(dir, "out/measurements.txt"))).toEqual(bytes);
  await expect(reopened.exportTo("../one", ref, dir, "out/measurements.txt", signal)).rejects.toThrow("export_failed");
  await symlink(tmpdir(), join(dir, "escape"), "dir");
  await symlink(root, join(dir, "store-link"), "dir");
  for (const path of [
    "../outside",
    "escape/new/output",
    "/tmp/outside",
    "store/private.txt",
    "store-link/private.txt",
  ]) {
    await expect(reopened.exportTo("../one", ref, dir, path, signal)).rejects.toThrow("export_failed");
  }
  expect(await readdir(join(dir, "out"))).toEqual(["measurements.txt"]);
  await reopened.removeSession("../one");
  await expect(store.page("../one", ref, {}, signal)).rejects.toThrow("result_unavailable");
});

test.each(["image/png", "application/octet-stream"])(
  "rejects %s before consuming or retaining it",
  async (mediaType) => {
    let consumed = false;
    async function* binary() {
      consumed = true;
      yield Buffer.from([137, 80, 78, 71]);
    }
    await expect(store.retain("s", binary(), mediaType, signal, "complete")).rejects.toThrow("only text and JSON");
    expect(consumed).toBe(false);
  },
);

test("text pages respect multibyte boundaries, and cursors cannot switch payload or representation", async () => {
  const input = `${"a".repeat(16383)}🪐${"𐀀".repeat(9000)}tail`;
  const { ref } = await store.retain("s", input, "text/plain", signal, "complete");
  const other = await store.retain("s", "other", "text/plain", signal, "complete");
  let page = await store.page("s", ref, {}, signal);
  expect(page.value).toBe("a".repeat(16383));
  const cursor = page.cursor!;
  await expect(store.page("s", other.ref, { cursor }, signal)).rejects.toThrow("invalid continuation");
  await expect(store.page("s", ref, { cursor, pointer: "" }, signal)).rejects.toThrow("invalid continuation");
  await expect(store.page("s", ref, { cursor: `text.0.0:${cursor.split(":")[1]}` }, signal)).rejects.toThrow(
    "invalid continuation",
  );
  let text = page.value as string;
  while (!page.complete) {
    page = await store.page("s", ref, { cursor: page.cursor }, signal);
    text += page.value;
  }
  expect(text).toBe(input);
});

test("large JSON children have bounded locations and previews; legacy selection is opt-in", async () => {
  const huge = "é".repeat(80_000);
  const array = Array.from({ length: 128 }, (_, i) => `${i}:${"x".repeat(700)}`);
  const input = JSON.stringify({ "~/": huge, samples: array, last: 712 });
  const { ref } = await store.retain("s", input, "text/plain", signal, "complete");
  expect(typeof (await store.page("s", ref, {}, signal)).value).toBe("string");
  const page = await store.page("s", ref, { pointer: "" }, signal);
  expect(page.value).toMatchObject({
    kind: "object",
    children: [
      { pointer: "/~0~1", byteLength: Buffer.byteLength(JSON.stringify(huge)) },
      { pointer: "/samples", byteLength: Buffer.byteLength(JSON.stringify(array)) },
      { pointer: "/last", value: 712 },
    ],
  });
  const selected = await store.page("s", ref, { pointer: "/~0~1" }, signal);
  expect(selected.value).toMatchObject({ pointer: "/~0~1", byteLength: Buffer.byteLength(JSON.stringify(huge)) });
  expect(JSON.stringify(selected.value).length).toBeLessThan(1000);
  expect((await store.page("s", ref, { pointer: "/samples/127" }, signal)).value).toBe(array[127]);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const batch = await store.page("s", ref, { pointer: "/samples", items: true, cursor }, signal);
    seen.push(...(batch.value as string[]));
    cursor = batch.cursor;
    if (cursor)
      await expect(store.page("s", ref, { pointer: "/samples2", items: true, cursor }, signal)).rejects.toThrow(
        "invalid continuation",
      );
  } while (cursor);
  expect(seen).toEqual(array);
  for (const pointer of ["/samples/01", "/absent", "/~2", "samples"]) {
    await expect(store.page("s", ref, { pointer }, signal)).rejects.toThrow("invalid_selector");
  }
  await expect(store.page("s", ref, { items: true }, signal)).rejects.toThrow("requires an array");
});

test("stream larger than guest memory yields a final maximum without a whole-document transfer", async () => {
  const record = JSON.stringify({ val: 1, padding: "a".repeat(65000) });
  async function* records() {
    const chunk = Buffer.from(`${record},`);
    yield Buffer.from('{"samples":[');
    for (let i = 0; i < 132; i++) yield chunk;
    yield Buffer.from('{"val":9001}]}');
  }
  const { ref } = await store.retain("s", records(), "application/json", signal, "complete");
  let count = 0;
  let max = 0;
  let cursor: string | undefined;
  do {
    const page = await store.page("s", ref, { pointer: "/samples", items: true, cursor }, signal);
    for (const item of page.value as { val: number }[]) {
      max = Math.max(max, item.val);
      count++;
    }
    cursor = page.cursor;
  } while (cursor);
  expect({ max, count }).toEqual({ max: 9001, count: 133 });
  expect((await store.page("s", ref, { pointer: "/samples/132/val" }, signal)).value).toBe(9001);
});

test("one unmaterializable array element still has a preview and can be exported as JSON", async () => {
  const input = `["${"x".repeat(8 * 1024 * 1024)}"]`;
  const { ref } = await store.retain("s", input, "application/json", signal, "complete");
  await expect(store.page("s", ref, { items: true }, signal)).rejects.toThrow("element exceeds guest budget");
  const { value } = await store.page("s", ref, { pointer: "/0" }, signal);
  expect(value).toMatchObject({ pointer: "/0", byteLength: input.length - 2 });
  await store.exportTo("s", ref, dir, "large.json", signal);
  expect(await readFile(join(dir, "large.json"), "utf8")).toBe(input);
});

test("a malformed tail, invalid UTF-8, or excess nesting cannot certify a complete array", async () => {
  for (const body of [
    '{"a":[1,2],"b":',
    '{"a":[1,2]}false',
    "[01]",
    '["\\uXYZW"]',
    "[1e+]",
    "[".repeat(129) + "]".repeat(129),
  ]) {
    const { ref } = await store.retain("s", body, "application/json", signal, "complete");
    await expect(
      store.page("s", ref, { items: true, pointer: body.startsWith("{") ? "/a" : "" }, signal),
    ).rejects.toThrow("invalid_selector");
  }
  async function* badUtf8() {
    yield Buffer.from([91, 34, 0xc0, 0xff, 34, 93]);
  }
  await expect(store.retain("s", badUtf8(), "application/json", signal, "complete")).rejects.toThrow();
});

test("quotas cover concurrent writers, roll back on error, and survive reopening", async () => {
  const limits = { totalBytes: 100_000, resultBytes: 95_000 };
  const a = createResultStore(root, limits);
  const b = createResultStore(root, limits);
  const body = "a".repeat(92_000);
  const writes = await Promise.allSettled([
    a.retain("a", body, "text/plain", signal, "complete"),
    b.retain("b", body, "text/plain", signal, "complete"),
  ]);
  expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(writes.filter((r) => r.status === "rejected").map((r) => String(r.reason))).toEqual([
    expect.stringContaining("aggregate byte quota"),
  ]);
  const c = createResultStore(root, limits);
  await expect(c.retain("c", "b".repeat(10_000), "text/plain", signal, "complete")).rejects.toThrow(
    "aggregate byte quota",
  );
  await Promise.all([a.removeSession("a"), b.removeSession("b")]);
  await expect(c.retain("c", body + body, "text/plain", signal, "complete")).rejects.toThrow("per-result byte quota");
  async function* fails() {
    yield Buffer.alloc(65536);
    throw new Error("producer stream failed");
  }
  await expect(c.retain("c", fails(), "text/plain", signal, "complete")).rejects.toThrow("producer stream failed");
  expect((await c.retain("c", body, "text/plain", signal, "complete")).byteLength).toBe(body.length);
});

test("explicitly partial JSON permits inspection but not a successful aggregate", async () => {
  const { ref } = await store.retain("s", "[11,29]", "application/json", signal, "partial");
  expect((await store.page("s", ref, { pointer: "/1" }, signal)).value).toBe(29);
  await expect(store.page("s", ref, { items: true }, signal)).rejects.toThrow("partial source");
});

test("object continuations survive reopening without losing escaped member paths", async () => {
  const entries = Array.from({ length: 600 }, (_, n) => [`x/${n}~`, `${n}-${"x".repeat(70)}`]);
  const { ref } = await store.retain(
    "s",
    JSON.stringify(Object.fromEntries(entries)),
    "application/json",
    signal,
    "complete",
  );
  let page = await store.page("s", ref, {}, signal);
  expect(page.complete).toBe(false);
  const locations = [];
  expect(JSON.stringify(page.value).length).toBeLessThanOrEqual(16384);
  const resumed = createResultStore(root);
  for (;;) {
    const value = page.value;
    if (!value || typeof value !== "object" || !("children" in value) || !Array.isArray(value.children))
      throw new Error("expected object children");
    locations.push(...value.children);
    if (page.complete) break;
    page = await resumed.page("s", ref, { cursor: page.cursor }, signal);
  }
  expect(locations).toHaveLength(entries.length);
  expect(locations).toEqual(entries.map(([, value], n) => ({ pointer: `/x~1${n}~0`, value })));
});

test("abandoned stage from a terminated process is reclaimed without touching committed results", async () => {
  const first = await store.retain("keep", "kept", "text/plain", signal, "complete");
  const mod = new URL("../../src/infrastructure/result-store.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {createResultStore} from ${JSON.stringify(mod)};
    async function* stream() {
      yield Buffer.alloc(65536);
      process.exit(17);
    }
    await createResultStore(${JSON.stringify(root)}).retain("crashed", stream(), "text/plain", new AbortController().signal, "complete");
  `,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  expect(await child.exited).toBe(17);
  const recovered = createResultStore(root, { totalBytes: 65540 });
  expect((await recovered.retain("fresh", "z".repeat(65536), "text/plain", signal, "complete")).byteLength).toBe(65536);
  expect((await recovered.page("keep", first.ref, {}, signal)).value).toBe("kept");
});

test("aborting a stalled producer promptly releases staged quota", async () => {
  const a = createResultStore(root, { totalBytes: 65536 });
  const ctl = new AbortController();
  const parked = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  async function* stalls() {
    yield Buffer.alloc(65536);
    parked.resolve();
    await unblock.promise;
  }
  const writing = a.retain("s", stalls(), "text/plain", ctl.signal, "complete");
  await parked.promise;
  ctl.abort(new Error("stopped"));
  try {
    await expect(writing).rejects.toThrow("stopped");
  } finally {
    unblock.resolve();
  }
  expect((await a.retain("s", "z".repeat(65536), "text/plain", signal, "complete")).byteLength).toBe(65536);
});

test("large serialized numbers cannot expand a small JSON source past the page budget", async () => {
  const body = `[${Array(1200).fill("1e20").join(",")}]`;
  const { ref } = await store.retain("s", body, "application/json", signal, "complete");
  const result = await store.page("s", ref, {}, signal);
  expect(result.complete).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(16384);
});

test("cancelling validation doesn't cache corruption or invalidate subsequent reads", async () => {
  const body = `[{"long":"${"a".repeat(512_000)}"},1234]`;
  const { ref } = await store.retain("s", body, "application/json", signal, "complete");
  const ctl = new AbortController();
  const reading = store.page("s", ref, { items: true }, ctl.signal);
  setImmediate(() => ctl.abort(new Error("cancel scan")));
  await expect(reading).rejects.toThrow("cancel scan");
  expect((await store.page("s", ref, { pointer: "/1" }, signal)).value).toBe(1234);
});
