// @summary Converts pre-Markdown memory stores, including the pre-rename knowledge store, into memory files
import { mkdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  allocateMemoryId,
  commitMemoryChange,
  formatIndexLine,
  isMemoryId,
  listMemoryFileIds,
  readIndexTitles,
  readMemoryFile,
  readStartupMemoryIndex,
  removeMemoryFile,
  summarizeMemoryContent,
  upsertIndexLine,
  withMemoryLock,
  writeMemoryFile,
} from "./store";
import type { MemoryEntry, MemoryType } from "./types";

const LEGACY_DIR = "knowledge";
const LEGACY_FILENAME = "knowledge.jsonl";
const JSONL_FILENAME = "memory.jsonl";
/** The converted store is kept beside the memory files; names starting with "." are never read as memory. */
const MIGRATED_FILENAME = ".memory.jsonl.migrated";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LEGACY_TYPES: Record<string, MemoryType> = {
  preference: "feedback",
  correction: "feedback",
  pattern: "project",
  discovery: "project",
  backlog: "project",
};

interface LegacyRecord {
  id: string;
  keepsId: boolean;
  type: MemoryType;
  content: string;
  modified: string;
  /** Undated records get the conversion time, which differs on every attempt. */
  dated: boolean;
  sessionId?: string;
}

/**
 * Move `<root>/knowledge/knowledge.jsonl` into the memory directory, then convert the JSONL store into memory
 * files and MEMORY.md lines. Superseded and unreadable entries are not converted, existing memory files are never
 * overwritten, and the original store is kept as `.memory.jsonl.migrated`.
 */
export async function migrateLegacyMemoryStore(root: string, memoryPath: string): Promise<void> {
  await moveLegacyKnowledgeStore(root, memoryPath);
  await convertJsonlStore(memoryPath);
}

/** A JSONL or already converted store is never replaced; the legacy store is then left for the user. */
async function moveLegacyKnowledgeStore(root: string, memoryPath: string): Promise<void> {
  const legacyDir = join(root, LEGACY_DIR);
  const legacyPath = join(legacyDir, LEGACY_FILENAME);
  if (!(await Bun.file(legacyPath).exists())) return;
  const jsonlPath = join(memoryPath, JSONL_FILENAME);
  if ((await Bun.file(jsonlPath).exists()) || (await Bun.file(join(memoryPath, MIGRATED_FILENAME)).exists())) return;
  await mkdir(memoryPath, { recursive: true });
  // A concurrent startup may have moved the store first.
  await rename(legacyPath, jsonlPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  // A legacy directory that still holds other files is left for the user.
  await rmdir(legacyDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
  });
}

async function convertJsonlStore(memoryPath: string): Promise<void> {
  const jsonlPath = join(memoryPath, JSONL_FILENAME);
  await withMemoryLock(memoryPath, async () => {
    const jsonlFile = Bun.file(jsonlPath);
    if (!(await jsonlFile.exists())) return;
    const previous = await readStartupMemoryIndex(memoryPath);
    if (previous === undefined) return;
    let index = previous ?? "";
    const linked = readIndexTitles(index);
    const records = parseLegacyRecords(await jsonlFile.text());
    const existing = new Map((await listMemoryFileIds(memoryPath)).map((id) => [id.toLowerCase(), id]));
    const taken = new Set<string>();
    for (const record of records) {
      if (record.keepsId) taken.add(record.id.toLowerCase());
    }
    const pending: MemoryEntry[] = [];
    for (const record of records) {
      const description = summarizeMemoryContent(record.content);
      let id = record.keepsId ? record.id : allocateMemoryId(description, taken);
      // Older conversions could leave unindexed notes. Reuse only an exact match, never overwrite a collision.
      let found = existing.get(id.toLowerCase());
      while (found) {
        const note = (await readMemoryFile(memoryPath, found))?.entry;
        if (note && matchesRecord(note, record)) {
          if (!linked.has(found)) index = upsertIndexLine(index, found, formatIndexLine(note));
          break;
        }
        if (record.keepsId) break;
        taken.add(id.toLowerCase());
        id = allocateMemoryId(description, taken);
        found = existing.get(id.toLowerCase());
      }
      taken.add(id.toLowerCase());
      if (found) continue;
      const entry: MemoryEntry = {
        id,
        name: id,
        description,
        type: record.type,
        content: record.content,
        modified: record.modified,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      };
      pending.push(entry);
      index = upsertIndexLine(index, id, formatIndexLine(entry));
    }
    await commitMemoryChange(memoryPath, previous, index, async () => {
      let written = 0;
      try {
        for (const entry of pending) {
          await writeMemoryFile(memoryPath, entry, {});
          written++;
        }
        await rename(jsonlPath, join(memoryPath, MIGRATED_FILENAME));
      } catch (error) {
        for (let i = 0; i < written; i++) {
          const entry = pending[i];
          const note = (await readMemoryFile(memoryPath, entry.id))?.entry;
          if (note && matchesRecord(note, entry)) await removeMemoryFile(memoryPath, entry.id);
        }
        throw error;
      }
    });
  });
}

function matchesRecord(note: MemoryEntry, record: LegacyRecord | MemoryEntry): boolean {
  const dated = !("dated" in record) || record.dated;
  if ((dated && note.modified !== record.modified) || note.sessionId !== record.sessionId) return false;
  return note.type === record.type && note.content === record.content;
}

function parseLegacyRecords(text: string): LegacyRecord[] {
  const records: Array<LegacyRecord & { supersedes?: string }> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const type = typeof value?.type === "string" ? LEGACY_TYPES[value.type] : undefined;
    const content = typeof value?.content === "string" ? value.content.trim() : "";
    if (typeof value?.id !== "string" || !type || !content) continue;
    const time = typeof value.timestamp === "number" ? value.timestamp : Date.parse(String(value.timestamp));
    const id = value.id.trim();
    const dated = Number.isFinite(time);
    records.push({
      id,
      keepsId: isMemoryId(id) && !UUID_PATTERN.test(id),
      type,
      content,
      modified: new Date(dated ? time : Date.now()).toISOString(),
      dated,
      ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
      ...(typeof value.supersedes === "string" ? { supersedes: value.supersedes } : {}),
    });
  }
  const superseded = new Set(records.flatMap((record) => (record.supersedes ? [record.supersedes] : [])));
  return records
    .filter((record) => !superseded.has(record.id))
    .sort((left, right) => left.modified.localeCompare(right.modified))
    .map(({ supersedes: _supersedes, ...record }) => record);
}
