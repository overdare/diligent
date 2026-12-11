// @summary Page original UTF-8 byte ranges without materializing a JSON document
import { pipeline } from "node:stream/promises";
import { jsonParser } from "stream-json/core/parser.js";
import verifier from "stream-json/utils/verifier.js";

export const PAGE_BYTES = 16 * 1024;
export const CHUNK_BYTES = 64 * 1024;
const PREVIEW_BYTES = 512;
const MAX_DEPTH = 128;

export interface ByteSource {
  length: number;
  read(start: number, length: number): Promise<Buffer>;
}
export interface Position {
  pos: number;
  index: number;
  kind: "array" | "object" | "text";
}
export interface Slice {
  json: string;
  next?: Position;
}

// Search raw bytes; latin1 gives one code unit per byte, including non-ASCII bytes.
async function findByte(src: ByteSource, start: number, pattern: RegExp) {
  for (let pos = start, size = 64; pos < src.length; size = Math.min(CHUNK_BYTES, size * 2)) {
    const buf = await src.read(pos, Math.min(size, src.length - pos));
    const i = buf.toString("latin1").search(pattern);
    if (i >= 0) return pos + i;
    pos += buf.length;
  }
  return src.length;
}
const nonSpace = /[^\x20\t\r\n]/;

async function validateDocument(src: ByteSource, signal: AbortSignal) {
  async function* input() {
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (let pos = 0; pos < src.length; pos += CHUNK_BYTES) {
      signal.throwIfAborted();
      const bytes = await src.read(pos, Math.min(CHUNK_BYTES, src.length - pos));
      yield utf8.decode(bytes, { stream: true });
    }
    yield utf8.decode();
  }
  await pipeline(input(), verifier.asStream({ maxDepth: MAX_DEPTH, ignoreBOM: true }), { signal });
}

const valueBounds = {
  123: [125, "startObject", "endObject"],
  91: [93, "startArray", "endArray"],
  34: [34, "startString", "endString"],
} as const;

// The file has already passed strict UTF-8 and JSON validation. Feed tokens up to
// each possible closing byte: only the parser decides whether it actually closes
// this value. Its closing event then corresponds to an exact original byte offset.
async function valueEnd(src: ByteSource, start: number, signal: AbortSignal) {
  const first = (await src.read(start, 1))[0];
  if (first !== 123 && first !== 91 && first !== 34) return findByte(src, start, /[\x20\t\r\n,}\]]/);
  const [last, opening, closing] = valueBounds[first];
  const parse = jsonParser({ packValues: false, maxDepth: MAX_DEPTH });
  let depth = 0;
  for (let pos = start, size = 128; pos < src.length; size = Math.min(CHUNK_BYTES, size * 2)) {
    signal.throwIfAborted();
    const buf = await src.read(pos, Math.min(size, src.length - pos));
    for (let i = 0; i < buf.length; ) {
      const candidate = buf.indexOf(last, i);
      const end = candidate < 0 ? buf.length : candidate + 1;
      const batch = parse(buf.toString("latin1", i, end));
      if (typeof batch !== "symbol")
        for (const token of batch.values) {
          if (token.name === opening) depth++;
          else if (token.name === closing && --depth === 0) return pos + end;
        }
      i = end;
    }
    pos += buf.length;
  }
  throw new Error("Incomplete JSON value");
}

type Container = "array" | "object";
interface Span {
  start: number;
  end: number;
}

// Punctuation here belongs to an already validated file. Only read a key's text
// when it fits the selector/output budget; values remain source ranges.
async function* members(
  src: ByteSource,
  kind: Container,
  pos: number,
  index: number,
  maxKey: number,
  signal: AbortSignal,
) {
  for (; ; index++) {
    pos = await findByte(src, pos, nonSpace);
    if ((await src.read(pos, 1))[0] === (kind === "array" ? 93 : 125)) return;
    let start = pos,
      key: string | undefined;
    if (kind === "object") {
      const keyEnd = await valueEnd(src, pos, signal);
      if (keyEnd - pos <= maxKey) key = JSON.parse((await src.read(pos, keyEnd - pos)).toString());
      const colon = await findByte(src, keyEnd, nonSpace);
      start = await findByte(src, colon + 1, nonSpace);
    } else {
      key = String(index);
    }
    const end = await valueEnd(src, start, signal);
    yield { pos, index, key, start, end };
    const separator = await findByte(src, end, nonSpace);
    if ((await src.read(separator, 1))[0] !== 44) return;
    pos = separator + 1;
  }
}

export async function textSlice(src: ByteSource, start: number, limit: number) {
  const buf = await src.read(start, Math.min(limit + 1, src.length - start));
  let end = Math.min(limit, buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  if (!end && buf.length) throw new Error("invalid UTF-8 text");
  return {
    text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, end)),
    end: start + end,
  };
}

export async function jsonSlice(
  src: ByteSource,
  pointer: string,
  cursor: Position | undefined,
  signal: AbortSignal,
): Promise<Slice> {
  let kind: Container,
    pos: number,
    index = 0;
  if (cursor) {
    if (cursor.kind === "text") throw new Error("Wrong continuation");
    ({ kind, pos, index } = cursor);
  } else {
    if (
      pointer &&
      (!pointer.startsWith("/") || /~(?:[^01]|$)/.test(pointer) || Buffer.byteLength(pointer) > PAGE_BYTES)
    )
      throw new Error("Invalid JSON Pointer");
    await validateDocument(src, signal);
    const start = await findByte(src, 0, nonSpace);
    let target: Span = { start, end: src.length };
    const parts = pointer.split("/");
    for (let depth = 0; ; depth++) {
      const tag = (await src.read(target.start, 1))[0];
      if (tag !== 91 && tag !== 123) {
        if (depth + 1 !== parts.length) throw new Error("JSON Pointer not found");
        const end = depth === 0 ? await valueEnd(src, target.start, signal) : target.end;
        const byteLength = end - target.start;
        if (byteLength <= PAGE_BYTES) return { json: (await src.read(target.start, byteLength)).toString() };
        const { text: preview } = await textSlice(src, target.start, PREVIEW_BYTES);
        return { json: JSON.stringify({ preview, byteLength }) };
      }
      kind = tag === 91 ? "array" : "object";
      pos = target.start + 1;
      if (depth + 1 === parts.length) break;
      const wanted = parts[depth + 1]!.replaceAll("~1", "/").replaceAll("~0", "~");
      let found: Span | undefined;
      for await (const child of members(src, kind, pos, 0, wanted.length * 6 + 2, signal)) {
        if (child.key !== wanted) continue;
        if (found) throw new Error("Ambiguous JSON Pointer: duplicate object key");
        found = child;
        if (kind === "array") break;
      }
      if (!found) throw new Error("JSON Pointer not found");
      target = found;
    }
  }
  const children: string[] = [];
  let used = 40,
    next: Position | undefined;
  for await (const item of members(src, kind, pos, index, PAGE_BYTES * 6 + 2, signal)) {
    if (item.key === undefined) throw new Error("Object key exceeds page budget; read in text mode");
    const path = `${pointer}/${item.key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    const member = `{"pointer":${JSON.stringify(path)},`;
    const len = item.end - item.start;
    let child: string;
    if (Buffer.byteLength(member) + len + 10 <= PAGE_BYTES - 40) {
      child = `${member}"value":${(await src.read(item.start, len)).toString()}}`;
    } else {
      const { text: preview } = await textSlice(src, item.start, Math.min(PREVIEW_BYTES, len));
      child = `${member}"byteLength":${len},"preview":${JSON.stringify(preview)}}`;
    }
    const cost = Buffer.byteLength(child) + 1;
    if (used + cost > PAGE_BYTES) {
      if (!children.length) throw new Error("Child pointer exceeds page budget; read in text mode");
      next = { kind, pos: item.pos, index: item.index };
      break;
    }
    children.push(child);
    used += cost;
  }
  return { json: `{"kind":"${kind}","children":[${children.join(",")}]}`, next };
}
