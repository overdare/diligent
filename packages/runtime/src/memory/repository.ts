// @summary Single owner of memory mutations and lookup shared by agent tools and client RPC
import {
  allocateMemoryId,
  commitMemoryChange,
  formatIndexLine,
  isMemoryId,
  listMemoryFileIds,
  type MemoryFile,
  readIndexSnapshot,
  readIndexTitles,
  readMemory,
  readMemoryFile,
  removeIndexLines,
  removeMemoryFile,
  summarizeMemoryContent,
  upsertIndexLine,
  withMemoryLock,
  writeMemoryFile,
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
      }
    }

    const previous = existing?.entry;
    if (existing && !previous) throw new Error(`Cannot overwrite ${id}.md: not a valid memory file.`);
    const description = input.description?.trim() || previous?.description || summarizeMemoryContent(content);
    if (!id) {
      const taken = new Set((await listMemoryFileIds(memoryPath)).map((fileId) => fileId.toLowerCase()));
      id = allocateMemoryId(input.name?.trim() || description, taken);
      status = "created";
    }
    const index = await readIndexSnapshot(memoryPath);
    const sessionId = previous?.sessionId ?? input.sessionId;
    const name = (input.name?.trim() || readIndexTitles(index ?? "").get(id) || previous?.name || id).replace(
      /[\r\n]+/g,
      " ",
    );
    const entry: MemoryEntry = {
      id,
      name,
      description,
      type: input.type,
      content,
      modified: new Date().toISOString(),
      ...(sessionId ? { sessionId } : {}),
    };
    const nextIndex = upsertIndexLine(index ?? "", id, formatIndexLine(entry));
    await commitMemoryChange(memoryPath, index, nextIndex, () =>
      writeMemoryFile(memoryPath, entry, existing?.frontmatter ?? {}),
    );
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
    const index = await readIndexSnapshot(memoryPath);
    const nextIndex = removeIndexLines(index ?? "", trimmed);
    const removedFile = await commitMemoryChange(memoryPath, index, nextIndex, () =>
      removeMemoryFile(memoryPath, trimmed),
    );
    return removedFile || nextIndex !== (index ?? "");
  });
}

/**
 * A query term also matches inside a longer word, so inflected and compound words are found without
 * language rules. Whole ID or title matches rank first, then whole words, then partial words, then recency.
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
      ...countMatchingTerms(entry, queryTokens),
    }))
    .filter(({ whole, partial }) => whole + partial > 0)
    .sort((left, right) => {
      if (left.exact !== right.exact) return left.exact ? -1 : 1;
      if (left.whole !== right.whole) return right.whole - left.whole;
      if (left.partial !== right.partial) return right.partial - left.partial;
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

/** Center previews on a whole-word hit, or else the first partial one, matching how search ranks. */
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
    if (hit === undefined && includesTerm(word, terms)) hit = match.index;
  }
  const start = Math.max(0, (hit ?? 0) - 80);
  const prefix = start ? "…" : "";
  const end = start + limit - prefix.length;
  if (end >= text.length) return prefix + text.slice(start);
  return `${prefix}${text.slice(start, end - 1).trimEnd()}…`;
}

function includesTerm(word: string, terms: ReadonlySet<string>): boolean {
  for (const term of terms) if (word.includes(term)) return true;
  return false;
}

/** Each term counts once, as a whole word when it has one. */
function countMatchingTerms(entry: MemoryEntry, terms: ReadonlySet<string>): { whole: number; partial: number } {
  // Joined with a separator so that a term never matches across two fields.
  const text = [entry.id, entry.name, entry.description, entry.content].join("\n").normalize("NFC").toLowerCase();
  const words = new Set(text.match(WORD));
  let whole = 0;
  let partial = 0;
  for (const term of terms) {
    if (words.has(term)) whole++;
    else if (text.includes(term)) partial++;
  }
  return { whole, partial };
}
