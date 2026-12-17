// @summary Single owner of memory mutations and lookup shared by agent tools and client RPC
import {
  allocateMemoryId,
  formatIndexLine,
  isMemoryId,
  listMemoryFileIds,
  type MemoryFile,
  readIndexTitles,
  readMemory,
  readMemoryFile,
  readMemoryIndex,
  removeIndexLines,
  removeMemoryFile,
  summarizeMemoryContent,
  upsertIndexLine,
  withMemoryLock,
  writeMemoryFile,
  writeMemoryIndex,
} from "./store";
import type { MemoryEntry, MemoryType } from "./types";

export interface MemoryUpsertInput {
  id?: string;
  type: MemoryType;
  name?: string;
  description?: string;
  content: string;
  sessionId?: string;
}

export type MemoryUpsertStatus = "created" | "updated" | "duplicate";

export interface MemoryUpsertResult {
  entry: MemoryEntry;
  status: MemoryUpsertStatus;
}

export interface MemoryQuery {
  id?: string;
  idPrefix?: string;
  query?: string;
}

/**
 * Create or revise a memory file and its MEMORY.md line. An explicit id updates that file or creates it.
 * Without an id, restating an existing memory with the same type and content refreshes it instead of adding a copy.
 */
export function upsertMemory(memoryPath: string, input: MemoryUpsertInput): Promise<MemoryUpsertResult> {
  const requestedId = input.id?.trim() || undefined;
  if (requestedId && !isMemoryId(requestedId)) {
    return Promise.reject(
      new Error(
        `Invalid memory id "${requestedId}": start with a letter or digit, then use letters, digits, ".", "_", or "-"`,
      ),
    );
  }
  const content = input.content.trim();
  if (!content) return Promise.reject(new Error("Memory content is required"));

  return withMemoryLock(memoryPath, async () => {
    let id = requestedId;
    let status: MemoryUpsertStatus = "updated";
    let existing: MemoryFile | undefined;
    if (id) {
      existing = await readMemoryFile(memoryPath, id);
      if (!existing) status = "created";
    } else {
      const normalized = normalizeContent(content);
      const duplicate = (await readMemory(memoryPath)).find(
        (entry) => entry.type === input.type && normalizeContent(entry.content) === normalized,
      );
      if (duplicate) {
        id = duplicate.id;
        existing = await readMemoryFile(memoryPath, id);
        status = "duplicate";
      } else {
        const taken = new Set((await listMemoryFileIds(memoryPath)).map((fileId) => fileId.toLowerCase()));
        id = allocateMemoryId(
          input.name?.trim() || input.description?.trim() || summarizeMemoryContent(content),
          taken,
        );
        status = "created";
      }
    }

    const previous = existing?.entry;
    if (existing && !previous) throw new Error(`Cannot overwrite ${id}.md: not a valid memory file.`);
    const index = await readMemoryIndex(memoryPath);
    const sessionId = previous?.sessionId ?? input.sessionId;
    const name = (input.name?.trim() || readIndexTitles(index).get(id) || previous?.name || id).replace(
      /[\r\n]+/g,
      " ",
    );
    // An editor can replace the summary without knowing about our frontmatter marker.
    const generated =
      existing?.autoDescription && previous && previous.description === summarizeMemoryContent(previous.content);
    const supplied = input.description?.trim() || (generated ? undefined : previous?.description);
    const description = supplied || summarizeMemoryContent(content);
    const entry: MemoryEntry = {
      id,
      name,
      description,
      type: input.type,
      content,
      modified: new Date().toISOString(),
      ...(sessionId ? { sessionId } : {}),
    };
    await writeMemoryFile(memoryPath, entry, existing?.frontmatter ?? {}, !supplied);
    const next = upsertIndexLine(index, id, formatIndexLine(entry));
    if (next !== index) await writeMemoryIndex(memoryPath, next);
    return { entry, status };
  });
}

/** Delete a memory file and its MEMORY.md line. Returns whether anything was removed. */
export function deleteMemory(memoryPath: string, id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!isMemoryId(trimmed)) return Promise.resolve(false);
  return withMemoryLock(memoryPath, async () => {
    const existing = await readMemoryFile(memoryPath, trimmed);
    if (existing && !existing.entry) throw new Error(`Cannot delete ${trimmed}.md: not a valid memory file.`);
    const index = await readMemoryIndex(memoryPath);
    const removedFile = existing ? await removeMemoryFile(memoryPath, trimmed) : false;
    const nextIndex = removeIndexLines(index, trimmed);
    if (nextIndex !== index) await writeMemoryIndex(memoryPath, nextIndex);
    return removedFile || nextIndex !== index;
  });
}

/**
 * Prefer a whole ID or title match, then distinct matching tokens and recency.
 */
export function searchMemory(entries: MemoryEntry[], { id, idPrefix, query }: MemoryQuery): MemoryEntry[] {
  const term = normalizeContent(query ?? "");
  const queryTokens = tokenize(term);
  if (term && !queryTokens.size) return [];
  let candidates = entries;
  if (id || idPrefix) {
    candidates = entries.filter((entry) => (!id || entry.id === id) && (!idPrefix || entry.id.startsWith(idPrefix)));
  }
  if (!term) {
    return candidates.toSorted((a, b) => b.modified.localeCompare(a.modified) || a.id.localeCompare(b.id));
  }
  return candidates
    .map((entry) => ({
      entry,
      exact: normalizeContent(entry.id) === term || normalizeContent(entry.name) === term,
      score: countMatchingTerms(entry, queryTokens),
    }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => {
      if (left.exact !== right.exact) return left.exact ? -1 : 1;
      if (left.score !== right.score) return right.score - left.score;
      return right.entry.modified.localeCompare(left.entry.modified) || left.entry.id.localeCompare(right.entry.id);
    })
    .map(({ entry }) => entry);
}

// biome-ignore lint/plugin/no-tiny-function: exact lookup and duplicate detection must normalize identically
function normalizeContent(content: string): string {
  return content.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

const WORD = /[\p{L}\p{N}\p{M}]+/gu;

export function tokenize(value: string | undefined): ReadonlySet<string> {
  return new Set(value?.normalize("NFC").toLowerCase().match(WORD) ?? []);
}

/** Use the same token boundaries in previews as in search. */
export function memoryExcerpt(content: string, terms: ReadonlySet<string>, limit: number): string {
  const text = content.normalize("NFC").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  if (!terms.size) return `${text.slice(0, limit - 1).trimEnd()}…`;
  let hit: number | undefined;
  for (const match of text.matchAll(WORD)) {
    const word = match[0].toLowerCase();
    if (terms.has(word)) {
      hit = match.index;
      break;
    }
  }
  const start = Math.max(0, (hit ?? 0) - 80);
  const prefix = start ? "…" : "";
  const end = start + limit - prefix.length;
  if (end >= text.length) return prefix + text.slice(start);
  return `${prefix}${text.slice(start, end - 1).trimEnd()}…`;
}

function countMatchingTerms(entry: MemoryEntry, terms: ReadonlySet<string>): number {
  const matched = new Set<string>();
  for (const field of [entry.id, entry.name, entry.description, entry.content]) {
    for (const match of field.normalize("NFC").toLowerCase().matchAll(WORD)) {
      if (terms.has(match[0])) matched.add(match[0]);
      if (matched.size === terms.size) return matched.size;
    }
  }
  return matched.size;
}
