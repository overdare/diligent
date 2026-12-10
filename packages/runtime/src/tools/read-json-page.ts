// @summary Bounded UTF-8 file slices and JSON Pointer selection without materializing the whole document
import { setImmediate as yieldTurn } from "node:timers/promises";
export const PAGE_BYTES = 16 * 1024;
export const CHUNK_BYTES = 64 * 1024;
const DEPTH = 128;
const PREVIEW_BYTES = 512;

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
  constructor(
    readonly src: ByteSource,
    readonly signal: AbortSignal,
    private readonly utf8?: TextDecoder,
  ) {}
  private async fill() {
    await yieldTurn();
    this.signal.throwIfAborted();
    this.base = this.pos;
    this.buf = await this.src.read(this.base, Math.min(CHUNK_BYTES, this.src.length - this.base));
    this.utf8?.decode(this.buf, { stream: this.base + this.buf.length < this.src.length });
  }
  async peek(): Promise<number> {
    if (this.pos >= this.src.length) return -1;
    if (this.pos < this.base || this.pos >= this.base + this.buf.length) await this.fill();
    return this.buf[this.pos - this.base]!;
  }
  async skipWhile(match: Uint8Array) {
    while (this.pos < this.src.length) {
      await this.peek();
      let i = this.pos - this.base;
      const end = this.buf.length;
      while (i < end && match[this.buf[i]!]) i++;
      this.pos = this.base + i;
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
    const key: string | undefined = len > max ? undefined : JSON.parse((await this.src.read(start, len)).toString());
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
  const scanner = new Scanner(src, signal, new TextDecoder("utf-8", { fatal: true }));
  await scanner.value();
  if ((await scanner.ws()) !== -1) invalid(malformed);
}

// Return the largest complete UTF-8 prefix within the requested byte budget.
export async function textSlice(src: ByteSource, start: number, limit: number) {
  const buf = await src.read(start, Math.min(limit + 1, src.length - start));
  let end = Math.min(limit, buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  if (!end && buf.length) invalid("invalid UTF-8 text");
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
  const s = new Scanner(src, signal);
  let kind: "array" | "object";
  let index = 0;
  if (!cursor) {
    await s.locate(pointer);
    const start = s.pos;
    const c = await s.peek();
    if (c !== 91 && c !== 123) {
      await s.value();
      const byteLength = s.pos - start;
      if (byteLength <= PAGE_BYTES) return { json: (await src.read(start, byteLength)).toString() };
      const { text: preview } = await textSlice(src, start, PREVIEW_BYTES);
      return { json: JSON.stringify({ preview, byteLength }) };
    }
    kind = c === 91 ? "array" : "object";
    s.pos = start + 1;
  } else {
    if (cursor.kind !== "array" && cursor.kind !== "object") invalid("wrong continuation");
    kind = cursor.kind;
    s.pos = cursor.pos;
    index = cursor.index;
  }
  const children: string[] = [];
  let used = 40;
  let next: Position | undefined;
  while ((await s.ws()) !== (kind === "array" ? 93 : 125)) {
    const pos = s.pos;
    // Escaped JSON keys may occupy six source bytes per decoded character.
    const key = kind === "array" ? String(index) : await s.key(PAGE_BYTES * 6 + 2);
    if (key === undefined) invalid("object key exceeds page budget; read in text mode");
    const path = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    const start = s.pos;
    await s.value();
    const len = s.pos - start;
    const member = `{"pointer":${JSON.stringify(path)},`;
    let child: string;
    if (Buffer.byteLength(member) + len + 10 <= PAGE_BYTES - 40) {
      child = `${member}"value":${(await src.read(start, len)).toString()}}`;
    } else {
      const { text: preview } = await textSlice(src, start, Math.min(PREVIEW_BYTES, len));
      child = `${member}"byteLength":${len},"preview":${JSON.stringify(preview)}}`;
    }
    const cost = Buffer.byteLength(child) + 1;
    if (used + cost > PAGE_BYTES) {
      if (!children.length) invalid("child pointer exceeds page budget; read in text mode");
      next = { pos, index, kind };
      break;
    }
    children.push(child);
    used += cost;
    index++;
    if ((await s.ws()) !== 44) break;
    s.pos++;
    if (used >= PAGE_BYTES) {
      next = { pos: s.pos, index, kind };
      break;
    }
  }
  return { json: `{"kind":"${kind}","children":[${children.join(",")}]}`, next };
}
