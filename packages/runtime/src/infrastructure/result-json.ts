// @summary Bounded byte-oriented JSON Pointer selection and sequential child paging
import { setImmediate as yieldTurn } from "node:timers/promises";
export const PAGE_BYTES = 16 * 1024;
export const CHUNK_BYTES = 64 * 1024;
const ITEM_BYTES = 8 * 1024 * 1024;
const DEPTH = 128;
const PREVIEW_BYTES = 512;

export interface ByteSource {
  length: number;
  read(start: number, length: number): Buffer;
}
export interface Position {
  pos: number;
  index: number;
  kind: "array" | "object" | "text";
}
export interface Slice {
  value: unknown;
  next?: Position;
}
export function invalid(message: string): never {
  throw new Error(`invalid_selector: ${message}`);
}
// Fixed byte classes for the scanner's hot loop.
const white = new Uint8Array(256);
for (const c of [32, 10, 13, 9]) white[c] = 1;
const digit = new Uint8Array(256).fill(1, 48, 58);
const stringByte = new Uint8Array(256).fill(1, 32);
stringByte[34] = stringByte[92] = 0;
const malformed = "malformed or truncated JSON";

// Never joins a token across blocks: even a single enormous string, key or number
// is scanned in fixed space. Yield on block boundaries so cancellation can run.
class Scanner {
  pos = 0;
  private base = 0;
  private buf: Buffer = Buffer.alloc(0);
  scanLimit = Infinity;
  constructor(
    readonly src: ByteSource,
    readonly signal: AbortSignal,
  ) {}
  private async fill() {
    await yieldTurn();
    this.signal.throwIfAborted();
    this.base = this.pos;
    this.buf = this.src.read(this.base, Math.min(CHUNK_BYTES, this.src.length - this.base));
  }
  async peek(): Promise<number> {
    if (this.pos >= this.scanLimit) throw beyondPage;
    if (this.pos >= this.src.length) return -1;
    if (this.pos < this.base || this.pos >= this.base + this.buf.length) await this.fill();
    return this.buf[this.pos - this.base]!;
  }
  async skipWhile(match: Uint8Array) {
    while (this.pos < this.src.length) {
      await this.peek();
      let i = this.pos - this.base;
      const end = Math.min(this.buf.length, this.scanLimit - this.base);
      while (i < end && match[this.buf[i]!]) i++;
      this.pos = this.base + i;
      if (this.pos >= this.scanLimit) throw beyondPage;
      if (i < this.buf.length) break;
    }
  }
  async ws() {
    await this.skipWhile(white);
    return this.peek();
  }
  async take(c: number) {
    if ((await this.peek()) !== c) invalid(malformed);
    this.pos++;
  }
  async string() {
    await this.take(34);
    while (true) {
      await this.skipWhile(stringByte);
      const c = await this.peek();
      this.pos++;
      if (c === 34) return;
      if (c !== 92) invalid(malformed);
      const esc = await this.peek();
      this.pos++;
      if (esc === 117) {
        for (let i = 0; i < 4; i++) {
          const h = await this.peek();
          if (!digit[h] && !(h >= 65 && h <= 70) && !(h >= 97 && h <= 102)) invalid(malformed);
          this.pos++;
        }
      } else if (![34, 47, 92, 98, 102, 110, 114, 116].includes(esc)) invalid(malformed);
    }
  }
  async number() {
    if ((await this.peek()) === 45) this.pos++;
    const c = await this.peek();
    if (!digit[c]) invalid(malformed);
    if (c === 48) this.pos++;
    else await this.skipWhile(digit);
    if ((await this.peek()) === 46) {
      this.pos++;
      if (!digit[await this.peek()]) invalid(malformed);
      await this.skipWhile(digit);
    }
    const e = await this.peek();
    if (e === 69 || e === 101) {
      this.pos++;
      const sign = await this.peek();
      if (sign === 45 || sign === 43) this.pos++;
      if (!digit[await this.peek()]) invalid(malformed);
      await this.skipWhile(digit);
    }
  }
  async value(depth = 0): Promise<void> {
    const c = await this.ws();
    if (c === 34) return this.string();
    if (c === 45 || digit[c]) return this.number();
    if (c === 110 || c === 102 || c === 116) {
      let literal = "true";
      if (c === 110) literal = "null";
      else if (c === 102) literal = "false";
      for (const ch of literal) await this.take(ch.charCodeAt(0));
      return;
    }
    if (c !== 91 && c !== 123) return invalid(malformed);
    if (depth >= DEPTH) invalid(`JSON nesting exceeds ${DEPTH}`);
    this.pos++;
    const end = c === 91 ? 93 : 125;
    if ((await this.ws()) !== end) {
      while (true) {
        if (c === 123) {
          await this.ws();
          await this.string();
          await this.ws();
          await this.take(58);
        }
        await this.value(depth + 1);
        if ((await this.ws()) === end) break;
        await this.take(44);
      }
    }
    this.pos++;
  }
  async key(max: number): Promise<string | undefined> {
    const start = this.pos;
    await this.string();
    const len = this.pos - start;
    const key: string | undefined = len > max ? undefined : JSON.parse(this.src.read(start, len).toString());
    await this.ws();
    await this.take(58);
    await this.ws();
    return key;
  }
  async locate(pointer: string) {
    await this.ws();
    if (!pointer) return;
    if (!pointer.startsWith("/") || /~(?:[^01]|$)/.test(pointer)) invalid("invalid JSON Pointer");
    if (Buffer.byteLength(pointer) > PAGE_BYTES) invalid("JSON Pointer exceeds page budget");
    for (const raw of pointer.slice(1).split("/")) {
      const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      const c = await this.peek();
      if (c !== 91 && c !== 123) invalid("pointer not found");
      this.pos++;
      let index = 0;
      let found = -1;
      while (true) {
        const next = await this.ws();
        if (next === 93 || next === 125) break;
        if ((c === 91 ? String(index++) : await this.key(key.length * 6 + 2)) === key) {
          if (found !== -1) invalid("ambiguous JSON Pointer: duplicate object key");
          found = this.pos;
          if (c === 91) break;
        }
        await this.value();
        if ((await this.ws()) !== 44) break;
        this.pos++;
      }
      if (found === -1) invalid("pointer not found");
      this.pos = found;
    }
  }
}

export async function validateJson(src: ByteSource, signal: AbortSignal) {
  const scanner = new Scanner(src, signal);
  await scanner.value();
  if ((await scanner.ws()) !== -1) invalid(malformed);
}

// Return the largest complete UTF-8 prefix within the requested byte budget.
export function textSlice(src: ByteSource, start: number, limit: number) {
  const buf = src.read(start, Math.min(limit + 1, src.length - start));
  let end = Math.min(limit, buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  return {
    text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, end)),
    end: start + end,
  };
}

const beyondPage = Symbol("JSON subtree exceeds one page");

// JSON numbers can grow on serialization (1e20 -> 21 digits); source length
// alone does not bound a worker message. Count its wire size without building
// another potentially multi-megabyte JSON string.
function wireBytes(value: unknown): number {
  if (typeof value === "string") {
    let bytes = 2 + Buffer.byteLength(value);
    const escapes = /["\\\u0000-\u001f\ud800-\udfff]/gu;
    for (let m = escapes.exec(value); m; m = escapes.exec(value)) {
      const c = m[0].charCodeAt(0);
      if (c >= 0xd800) bytes += 3;
      else if (c < 32 && c !== 8 && c !== 9 && c !== 10 && c !== 12 && c !== 13) bytes += 5;
      else bytes++;
    }
    return bytes;
  }
  if (typeof value === "number" && !Number.isFinite(value))
    invalid("number exceeds the JSON reader's numeric range; export the original JSON");
  if (value === null || typeof value !== "object") return String(value).length;
  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) bytes += wireBytes(item) + 1;
    return bytes - Number(value.length > 0);
  }
  for (const key in value) {
    if (Object.hasOwn(value, key)) bytes += wireBytes(key) + 2 + wireBytes((value as Record<string, unknown>)[key]);
  }
  return bytes - Number(bytes > 2);
}

export async function jsonSlice(
  src: ByteSource,
  pointer: string,
  items: boolean,
  cursor: Position | undefined,
  signal: AbortSignal,
): Promise<Slice> {
  const s = new Scanner(src, signal);
  let kind: "array" | "object";
  let index = 0;
  if (!cursor) {
    await s.locate(pointer);
    const start = s.pos;
    const c = await s.peek();
    if (items && c !== 91) invalid("items requires an array");
    if (!items) {
      const container = c === 91 || c === 123;
      if (container) s.scanLimit = start + PAGE_BYTES + 1;
      try {
        await s.value();
        const len = s.pos - start;
        if (len <= PAGE_BYTES) {
          const value: unknown = JSON.parse(src.read(start, len).toString());
          if (wireBytes(value) <= PAGE_BYTES) return { value };
        }
        if (!container)
          return { value: { pointer, preview: textSlice(src, start, PREVIEW_BYTES).text, byteLength: len } };
      } catch (e) {
        if (e !== beyondPage) throw e;
      }
      s.scanLimit = Infinity;
    }
    kind = c === 91 ? "array" : "object";
    s.pos = start + 1;
  } else {
    if (cursor.kind !== "array" && cursor.kind !== "object") invalid("wrong continuation");
    kind = cursor.kind;
    s.pos = cursor.pos;
    index = cursor.index;
  }
  const children: unknown[] = [];
  let used = items ? 2 : 40;
  const result = items ? children : { kind, children };
  const budget = items ? CHUNK_BYTES : PAGE_BYTES;
  while ((await s.ws()) !== (kind === "array" ? 93 : 125)) {
    const pos = s.pos;
    // Escaped JSON keys may occupy six source bytes per decoded character.
    const key = kind === "array" ? String(index) : await s.key(PAGE_BYTES * 6 + 2);
    if (key === undefined) invalid("object key exceeds page budget; export the original JSON");
    const path = items ? "" : `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    const start = s.pos;
    await s.value();
    const len = s.pos - start;
    if (items && len > ITEM_BYTES)
      invalid("array element exceeds guest budget; select a field or export the original JSON");
    const overhead = items ? 1 : 50 + Buffer.byteLength(JSON.stringify(path));
    let preview = !items && overhead + len > PAGE_BYTES - 40;
    if (items && children.length && used + len > budget) return { value: result, next: { pos, index, kind } };
    let value: unknown;
    let cost = overhead;
    if (!preview) {
      value = JSON.parse(src.read(start, len).toString());
      const size = wireBytes(value);
      if (items && size + 2 > ITEM_BYTES)
        invalid("array element exceeds guest budget; select a field or export the original JSON");
      if (!items && overhead + size > PAGE_BYTES - 40) preview = true;
      else cost += size;
    }
    const snippet = preview ? textSlice(src, start, Math.min(PREVIEW_BYTES, len)).text : undefined;
    if (snippet !== undefined) cost += Buffer.byteLength(JSON.stringify(snippet));
    if (children.length && used + cost > budget) return { value: result, next: { pos, index, kind } };
    if (!items && used + cost > budget) invalid("child pointer exceeds page budget; export the original JSON");
    if (snippet !== undefined) children.push({ pointer: path, preview: snippet, byteLength: len });
    else children.push(items ? value : { pointer: path, value });
    used += cost;
    index++;
    if ((await s.ws()) !== 44) break;
    s.pos++;
    if (used >= budget) return { value: result, next: { pos: s.pos, index, kind } };
  }
  return { value: result };
}
