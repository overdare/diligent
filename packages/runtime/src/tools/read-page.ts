// @summary Read one bounded text or JSON page from an existing regular file; cursors never grant file access
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import {
  type ByteSource,
  CHUNK_BYTES,
  jsonSlice,
  PAGE_BYTES,
  type Position,
  type Slice,
  textSlice,
  validateJson,
} from "./read-json-page";

interface PageOptions {
  format: "text" | "json";
  pointer?: string;
  cursor?: string;
}
const key = randomBytes(32);

// biome-ignore lint/plugin/no-tiny-function: signing and mutation detection must use exactly the same revision fields.
function revision(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function fileSource(handle: FileHandle, length: number, signal: AbortSignal): ByteSource {
  let base = 0,
    cache: Buffer = Buffer.alloc(0);
  return {
    length,
    async read(start, count) {
      signal.throwIfAborted();
      if (start < base || start + count > base + cache.length) {
        base = start;
        cache = Buffer.allocUnsafe(Math.min(length - start, Math.max(count, CHUNK_BYTES)));
        for (let n = 0; n < cache.length; ) {
          const { bytesRead } = await handle.read(cache, n, cache.length - n, base + n);
          if (!bytesRead) throw new Error("File changed during read; start a new page");
          n += bytesRead;
        }
      }
      return cache.subarray(start - base, start - base + count);
    },
  };
}

// A continuation certifies that the exact JSON file revision was validated on the first page.
// No stored cursors, open handles across calls, or re-scanning earlier pages.
function continuations(path: string, version: string, options: PageOptions) {
  const context = JSON.stringify([path, version, options.format, options.pointer ?? ""]);
  // biome-ignore lint/plugin/no-tiny-function: signing and verification share the exact file/selection binding.
  const mac = (position: string) => createHmac("sha256", key).update(context).update(position).digest("base64url");
  let position: Position | undefined;
  if (options.cursor !== undefined) {
    const m = /^((array|object|text):(\d{1,16}):(\d{1,16}))\.([\w-]{43})$/.exec(options.cursor);
    if (!m || !timingSafeEqual(Buffer.from(mac(m[1])), Buffer.from(m[5])))
      throw new Error("Invalid or stale cursor; start a new page");
    position = { kind: m[2] as Position["kind"], pos: Number(m[3]), index: Number(m[4]) };
  }
  return {
    position,
    encode(next: Position) {
      const body = `${next.kind}:${next.pos}:${next.index}`;
      return `${body}.${mac(body)}`;
    },
  };
}

async function textPage(src: ByteSource, start: number): Promise<Slice> {
  for (let budget = PAGE_BYTES; ; budget = Math.floor(budget / 2)) {
    const { text, end } = await textSlice(src, start, budget);
    if (text.includes("\0")) throw new Error("Binary data cannot be read as UTF-8 text");
    const json = JSON.stringify(text);
    if (Buffer.byteLength(json) <= PAGE_BYTES)
      return { json, next: end < src.length ? { kind: "text", pos: end, index: 0 } : undefined };
  }
}

export async function readFilePage(path: string, options: PageOptions, signal: AbortSignal): Promise<string> {
  if (options.format === "text" && options.pointer !== undefined)
    throw new Error("JSON Pointer requires JSON page format");
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Paging requires a regular file of addressable size");
    const version = revision(stat);
    const cursor = continuations(path, version, options);
    const src = fileSource(file, Number(stat.size), signal);
    let page: Slice;
    if (options.format === "json") {
      if (!cursor.position) await validateJson(src, signal);
      page = await jsonSlice(src, options.pointer ?? "", cursor.position, signal);
    } else {
      page = await textPage(src, cursor.position?.pos ?? 0);
    }
    signal.throwIfAborted();
    if (revision(await file.stat({ bigint: true })) !== version)
      throw new Error("File changed during read; start a new page");
    // jsonSlice returns validated source fragments, including numeric literals without a lossy JS round trip.
    if (!page.next) return `{"value":${page.json},"complete":true}`;
    return `{"value":${page.json},"complete":false,"cursor":${JSON.stringify(cursor.encode(page.next))}}`;
  } finally {
    await file.close();
  }
}
