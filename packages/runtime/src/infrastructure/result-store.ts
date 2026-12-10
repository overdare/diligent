// @summary Immutable session results, transactionally quota-limited and addressable in bounded pages
import { dlopen, ptr } from "bun:ffi";
import { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, openSync } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { ResultPageOptions, RetainedResultStore } from "@diligent/core/tool-contract";
import { interruptibleBytes } from "./result-bytes";
import {
  type ByteSource,
  CHUNK_BYTES,
  invalid,
  jsonSlice,
  PAGE_BYTES,
  type Position,
  type Slice,
  textSlice,
  validateJson,
} from "./result-json";

type Completeness = "complete" | "partial";
export interface ResultStore extends RetainedResultStore {
  removeSession(sessionId: string): Promise<void>;
}
interface Stored {
  ref: string;
  byteLength: number;
  mediaType: string;
  sourceCompleteness: Completeness;
  secret: Uint8Array;
  utf8: number;
  validation: string | null;
}
const liveStages = new Set<string>();
const unavailable = "result_unavailable: retained result not found";

// SQLite owns the staging records, immutable blocks, quota ledger and commit bit.
// Reserving bytes and inserting their block in the same transaction covers other
// sessions, instances and processes without a volatile in-memory usage estimate.
const schema = `
  CREATE TABLE IF NOT EXISTS results (
    ref TEXT PRIMARY KEY, session TEXT NOT NULL, mediaType TEXT NOT NULL, sourceCompleteness TEXT NOT NULL,
    owner INTEGER, byteLength INTEGER NOT NULL DEFAULT 0, secret BLOB NOT NULL, utf8 INTEGER NOT NULL DEFAULT 1,
    validation TEXT
  );
  CREATE INDEX IF NOT EXISTS results_session ON results(session);
  CREATE TABLE IF NOT EXISTS blocks (
    ref TEXT NOT NULL REFERENCES results(ref) ON DELETE CASCADE, n INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(ref,n)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY CHECK(id=1), bytes INTEGER NOT NULL);
  INSERT OR IGNORE INTO quota VALUES(1,0);
  CREATE TRIGGER IF NOT EXISTS release_bytes AFTER DELETE ON results BEGIN
    UPDATE quota SET bytes=bytes-OLD.byteLength WHERE id=1;
  END;
`;

function sourceFor(db: Database, row: Stored): ByteSource {
  const query = db.query<{ bytes: Uint8Array }, [string, number]>("SELECT bytes FROM blocks WHERE ref=? AND n=?");
  let cached = -1;
  let buf: Buffer = Buffer.alloc(0);
  return {
    length: row.byteLength,
    read(start, length) {
      if (!length) return Buffer.alloc(0);
      let dest: Buffer | undefined;
      for (let done = 0; done < length; ) {
        const at = start + done;
        const n = Math.floor(at / CHUNK_BYTES);
        if (n !== cached) {
          const block = query.get(row.ref, n)?.bytes;
          if (!block || block.byteLength !== Math.min(CHUNK_BYTES, row.byteLength - n * CHUNK_BYTES))
            throw new Error(unavailable);
          buf = Buffer.from(block.buffer, block.byteOffset, block.byteLength);
          cached = n;
        }
        const offset = at % CHUNK_BYTES;
        const count = Math.min(buf.length - offset, length - done);
        if (!done && count === length) return buf.subarray(offset, offset + count);
        dest ??= Buffer.allocUnsafe(length);
        buf.copy(dest, done, offset, offset + count);
        done += count;
      }
      return dest!;
    },
  };
}

function* encodeString(text: string) {
  // Do not split a surrogate pair when encoding an already-buffered legacy string.
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + PAGE_BYTES, text.length);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--;
    yield Buffer.from(text.slice(start, end));
    start = end;
  }
}

// Bind mkdir/open/link/unlink to an already opened directory, not a path that
// can be swapped for a symlink while the export is copying a large payload.
// Node has no openat API. Use directory-relative syscalls on Darwin, fd paths
// on Linux, and non-delete-sharing directory handles on Windows.
function darwinFilesystem() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "ptr", "u16"], returns: "i32" },
    mkstempsat_np: { args: ["i32", "ptr", "i32"], returns: "i32" },
    linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
  });
}
interface PinnedDirectory {
  path: string;
  fd?: number;
  close(): void | Promise<void>;
}
async function pinDirectory(path: string): Promise<PinnedDirectory> {
  if (process.platform === "win32") {
    const kernel = dlopen("kernel32.dll", {
      CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
      CloseHandle: { args: ["i64"], returns: "i32" },
    });
    const name = Buffer.from(`${path}\0`, "utf16le");
    // OPEN_EXISTING | FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
    const handle = kernel.symbols.CreateFileW(ptr(name), 0, 1, null, 3, 0x02200000, null);
    if (handle === -1n) {
      kernel.close();
      throw new Error("cannot pin workspace directory");
    }
    return {
      path,
      close() {
        kernel.symbols.CloseHandle(handle);
        kernel.close();
      },
    };
  }
  if (process.platform === "darwin") {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    return {
      path,
      fd,
      close() {
        closeSync(fd);
      },
    };
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const id = await handle.stat({ bigint: true });
    const anchor = `/proc/self/fd/${handle.fd}`;
    const bound = await stat(anchor, { bigint: true });
    if (id.dev !== bound.dev || id.ino !== bound.ino) throw new Error("cannot pin workspace directory");
    return {
      path: anchor,
      close() {
        return handle.close();
      },
    };
  } catch (e) {
    await handle.close();
    throw e;
  }
}

export function createResultStore(
  root: string,
  limits: { resultBytes?: number; totalBytes?: number } = {},
): ResultStore {
  const resultLimit = limits.resultBytes ?? 256 * 1024 * 1024;
  const totalLimit = limits.totalBytes ?? 1024 * 1024 * 1024;
  const path = join(resolve(root), "results.sqlite");
  let initialized = false;
  async function connect() {
    if (!initialized) await mkdir(root, { recursive: true, mode: 0o700 });
    const db = new Database(path, { create: true });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      if (!initialized) {
        db.exec("PRAGMA auto_vacuum=FULL; PRAGMA journal_mode=WAL");
        db.exec(schema);
        db.transaction(() => {
          for (const { ref, owner } of db
            .query<{ ref: string; owner: number }, []>("SELECT ref, owner FROM results WHERE owner IS NOT NULL")
            .all()) {
            if (owner !== process.pid) {
              try {
                process.kill(owner, 0);
                continue;
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue;
              }
            } else if (liveStages.has(ref)) continue;
            db.query("DELETE FROM results WHERE ref=?").run(ref);
          }
        }).immediate();
        initialized = true;
      }
      return db;
    } catch (e) {
      db.close();
      throw e;
    }
  }
  function lookup(db: Database, session: string, ref: string) {
    const row = db
      .query<Stored, [string, string]>("SELECT * FROM results WHERE session=? AND ref=? AND owner IS NULL")
      .get(session, ref);
    if (!row) throw new Error(unavailable);
    return row;
  }
  return {
    async retain(
      sessionId: string,
      source: string | AsyncIterable<Uint8Array>,
      mediaType: string,
      signal: AbortSignal,
      sourceCompleteness: Completeness,
    ) {
      signal.throwIfAborted();
      const ref = `result_${randomUUID()}`;
      let db: Database | undefined;
      let staged = false;
      try {
        db = await connect();
        const conn = db;
        liveStages.add(ref);
        conn
          .query("INSERT INTO results(ref,session,mediaType,sourceCompleteness,secret,owner) VALUES(?,?,?,?,?,?)")
          .run(ref, sessionId, mediaType, sourceCompleteness, randomBytes(32), process.pid);
        staged = true;
        let byteLength = 0;
        let block = 0;
        let utf8 = true;
        const textual = /^(?:text\/|application\/json(?:\s*;|$)|[^;]+\+json(?:\s*;|$))/i.test(mediaType.trim());
        const decoder = typeof source !== "string" && textual ? new TextDecoder("utf-8", { fatal: true }) : undefined;
        const reserve = conn.query("UPDATE quota SET bytes=bytes+? WHERE id=1 AND bytes+?<=?");
        const insert = conn.query("INSERT INTO blocks VALUES(?,?,?)");
        const extend = conn.query("UPDATE results SET byteLength=byteLength+? WHERE ref=?");
        const append = conn.transaction((bytes: Uint8Array) => {
          const len = bytes.byteLength;
          if (!reserve.run(len, len, totalLimit).changes) throw new Error("aggregate byte quota exceeded");
          insert.run(ref, block++, bytes);
          extend.run(len, ref);
        });
        let pending: Buffer | undefined;
        let used = 0;
        const stream = typeof source === "string" ? encodeString(source) : interruptibleBytes(source, signal);
        for await (const bytes of stream) {
          signal.throwIfAborted();
          if (!(bytes instanceof Uint8Array)) throw new Error("producer yielded non-byte data");
          byteLength += bytes.byteLength;
          if (byteLength > resultLimit) throw new Error("per-result byte quota exceeded");
          for (let i = 0; i < bytes.length; ) {
            const count = Math.min(CHUNK_BYTES - used, bytes.length - i);
            const slice = bytes.subarray(i, i + count);
            if (utf8 && decoder) {
              try {
                decoder.decode(slice, { stream: true });
              } catch {
                utf8 = false;
              }
            }
            if (!used && count === CHUNK_BYTES) append.immediate(slice);
            else {
              pending ??= Buffer.allocUnsafe(CHUNK_BYTES);
              pending.set(slice, used);
              used += count;
              if (used === CHUNK_BYTES) {
                append.immediate(pending);
                used = 0;
              }
            }
            i += count;
            // Buffered producers may deliver one very large chunk or many resolved promises.
            if ((byteLength - bytes.length + i) % (1024 * 1024) < count) {
              await yieldTurn();
              signal.throwIfAborted();
            }
          }
        }
        signal.throwIfAborted();
        if (used) append.immediate(pending!.subarray(0, used));
        if (utf8 && decoder) {
          try {
            decoder.decode();
          } catch {
            utf8 = false;
          }
        }
        if (!conn.query("UPDATE results SET utf8=?,owner=NULL WHERE ref=?").run(Number(utf8), ref).changes)
          throw new Error("session deleted");
        staged = false;
        return { ref, byteLength, mediaType, sourceCompleteness };
      } catch (e) {
        if (signal.aborted) signal.throwIfAborted();
        throw new Error(`producer_succeeded_result_not_retained: ${e instanceof Error ? e.message : String(e)}`, {
          cause: e,
        });
      } finally {
        try {
          if (staged) db?.query("DELETE FROM results WHERE ref=?").run(ref);
        } finally {
          liveStages.delete(ref);
          db?.close();
        }
      }
    },
    async page(
      sessionId: string,
      ref: string,
      options: ResultPageOptions,
      signal: AbortSignal,
    ): Promise<{ value: unknown; cursor?: string; complete: boolean }> {
      signal.throwIfAborted();
      const db = await connect();
      try {
        const row = lookup(db, sessionId, ref);
        const src = sourceFor(db, row);
        const { pointer, items = false, byteMode = false, cursor } = options;
        if (pointer !== undefined && (typeof pointer !== "string" || Buffer.byteLength(pointer) > PAGE_BYTES))
          invalid("invalid pointer");
        if (byteMode && (items || pointer !== undefined)) invalid("byte mode does not accept a selector");
        if (items && row.sourceCompleteness === "partial") invalid("cannot iterate a partial source");
        const type = row.mediaType.split(";", 1)[0]!.trim().toLowerCase();
        const json = type === "application/json" || type.endsWith("+json");
        const text = type.startsWith("text/");
        let mode = "binary";
        if (byteMode) mode = "bytes";
        else if (items) mode = "items";
        else if (json || (pointer !== undefined && text)) mode = "json";
        else if (text) mode = "text";
        const sign = (body: string) =>
          createHmac("sha256", row.secret)
            .update(JSON.stringify([ref, mode, pointer ?? null, body]))
            .digest("base64url");
        let position: Position | undefined;
        if (cursor !== undefined) {
          if (typeof cursor !== "string" || cursor.length > 128) invalid("invalid continuation");
          const m = /^(array|object|bytes|text)\.(\d{1,16})\.(\d{1,16}):([A-Za-z0-9_-]{43})$/.exec(cursor);
          if (!m || !timingSafeEqual(Buffer.from(sign(cursor.split(":")[0]!)), Buffer.from(m[4]!)))
            invalid("invalid continuation");
          position = { kind: m[1] as Position["kind"], pos: Number(m[2]), index: Number(m[3]) };
        }
        const start = position?.pos ?? 0;
        let slice: Slice;
        if (byteMode) {
          const bytes = src.read(start, Math.min(CHUNK_BYTES, src.length - start));
          const pos = start + bytes.length;
          slice = {
            value: bytes.toString("base64"),
            next: pos < src.length ? { kind: "bytes", pos, index: 0 } : undefined,
          };
        } else if (mode === "json" || items) {
          if (!json && !text) invalid("binary data does not support JSON selection");
          if (!row.utf8) invalid("invalid UTF-8 in JSON");
          // Verify the whole document, not just the selected array: bad trailing data
          // must never turn a partial aggregation into apparent success. Cache validity,
          // not an unbounded index; the next page starts at its signed byte offset.
          if (row.validation === null) {
            try {
              await validateJson(src, signal);
              row.validation = "valid";
            } catch (e) {
              if (!(e instanceof Error) || !e.message.startsWith("invalid_selector:")) throw e;
              row.validation = e.message;
            }
            db.query("UPDATE results SET validation=? WHERE ref=?").run(row.validation, ref);
          }
          if (row.validation !== "valid") throw new Error(row.validation);
          slice = await jsonSlice(src, pointer ?? "", items, position, signal);
        } else if (mode === "text") {
          if (!row.utf8) invalid("invalid UTF-8 text; use byte chunks");
          const { text: value, end } = textSlice(src, start, PAGE_BYTES);
          slice = { value, next: end < src.length ? { kind: "text", pos: end, index: 0 } : undefined };
        } else {
          if (pointer !== undefined) invalid("binary data does not support JSON selection");
          slice = { value: { mediaType: row.mediaType, byteLength: row.byteLength } };
        }
        signal.throwIfAborted();
        if (!slice.next) return { value: slice.value, complete: true };
        const body = `${slice.next.kind}.${slice.next.pos}.${slice.next.index}`;
        return { value: slice.value, cursor: `${body}:${sign(body)}`, complete: false };
      } finally {
        db.close();
      }
    },
    async exportTo(
      sessionId: string,
      ref: string,
      cwd: string,
      relativePath: string,
      signal: AbortSignal,
    ): Promise<void> {
      signal.throwIfAborted();
      const db = await connect();
      try {
        const row = lookup(db, sessionId, ref);
        try {
          if (
            !relativePath ||
            isAbsolute(relativePath) ||
            win32.parse(relativePath).root ||
            relativePath.split(/[\\/]/).includes("..") ||
            relativePath.includes("\0")
          )
            throw new Error("expected a relative workspace file path");
          const workspace = await realpath(cwd);
          const target = resolve(workspace, relativePath);
          const parent = dirname(target);
          const backing = await realpath(root);
          const inBacking = relative(backing, target);
          if (!isAbsolute(inBacking) && inBacking !== ".." && !inBacking.startsWith(`..${sep}`))
            throw new Error("private result storage is not an export destination");
          if (!relative(workspace, target) || basename(relativePath) === "." || relativePath.endsWith(sep))
            throw new Error("expected a file path");
          if (
            process.platform === "win32" &&
            relativePath
              .split(/[\\/]/)
              .some((part) => /[:. ]$|:|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
          )
            throw new Error("unsafe Windows file name");
          const privateId = await stat(backing, { bigint: true });
          const pins = [await pinDirectory(workspace)];
          let pinned = pins[0];
          let native: ReturnType<typeof darwinFilesystem> | undefined;
          try {
            if (process.platform === "darwin") native = darwinFilesystem();
            let dir = workspace;
            for (const part of relative(workspace, parent).split(sep).filter(Boolean)) {
              dir = join(dir, part);
              const child = join(pinned.path, part);
              if (native && pinned.fd !== undefined) {
                const name = Buffer.from(`${part}\0`);
                native.symbols.mkdirat(pinned.fd, ptr(name), 0o755);
                const fd = native.symbols.openat(
                  pinned.fd,
                  ptr(name),
                  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
                );
                if (fd < 0) throw new Error("cannot open workspace subdirectory without following links");
                pinned = {
                  path: dir,
                  fd,
                  close() {
                    closeSync(fd);
                  },
                };
              } else {
                try {
                  await mkdir(child);
                } catch (e) {
                  if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
                }
                pinned = await pinDirectory(child);
              }
              pins.push(pinned);
              let id: BigIntStats;
              if (pinned.fd === undefined) id = await stat(pinned.path, { bigint: true });
              else id = fstatSync(pinned.fd, { bigint: true });
              if (id.dev === privateId.dev && id.ino === privateId.ino)
                throw new Error("private result storage is not an export destination");
              if (!(await lstat(child)).isDirectory() || (await realpath(dir)) !== dir)
                throw new Error("unsafe workspace directory");
            }
            const temp = join(pinned.path, `.result-${randomUUID()}.tmp`);
            const template = Buffer.from(".result-XXXXXX.tmp\0");
            const dirfd = pinned.fd;
            let file: FileHandle;
            if (native && dirfd !== undefined) {
              const fd = native.symbols.mkstempsat_np(dirfd, ptr(template), 4);
              if (fd < 0) throw new Error("cannot stage workspace export");
              try {
                // Darwin /dev/fd duplicates the already-open file descriptor.
                file = await open(`/dev/fd/${fd}`, "r+");
              } catch (e) {
                native.symbols.unlinkat(dirfd, ptr(template), 0);
                throw e;
              } finally {
                closeSync(fd);
              }
            } else file = await open(temp, "wx", 0o600);
            let cleanupFailed = false;
            try {
              const src = sourceFor(db, row);
              for (let pos = 0; pos < src.length; ) {
                signal.throwIfAborted();
                const bytes = src.read(pos, Math.min(CHUNK_BYTES, src.length - pos));
                await file.writeFile(bytes);
                pos += bytes.length;
              }
              await file.sync();
              const expected =
                dirfd === undefined ? await stat(pinned.path, { bigint: true }) : fstatSync(dirfd, { bigint: true });
              const actual = await stat(parent, { bigint: true });
              if (actual.dev !== expected.dev || actual.ino !== expected.ino || (await realpath(parent)) !== parent)
                throw new Error("workspace directory changed");
              signal.throwIfAborted();
              if (native && dirfd !== undefined) {
                const name = Buffer.from(`${basename(target)}\0`);
                if (native.symbols.linkat(dirfd, ptr(template), dirfd, ptr(name), 0) !== 0)
                  throw new Error("cannot publish export without overwriting");
              } else await link(temp, join(pinned.path, basename(target)));
            } finally {
              try {
                await file.close();
              } finally {
                if (native && dirfd !== undefined) {
                  cleanupFailed = native.symbols.unlinkat(dirfd, ptr(template), 0) !== 0;
                } else await unlink(temp);
              }
            }
            if (cleanupFailed) throw new Error("cannot clean export staging file");
          } finally {
            native?.close();
            for (const pin of pins.reverse()) await pin.close();
          }
        } catch (e) {
          signal.throwIfAborted();
          throw new Error(`export_failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
      } finally {
        db.close();
      }
    },
    async removeSession(sessionId: string) {
      if (!initialized && !(await Bun.file(path).exists())) return;
      const db = await connect();
      try {
        db.query("DELETE FROM results WHERE session=?").run(sessionId);
      } finally {
        db.close();
      }
    },
  };
}
