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
    const index = await readMemoryIndex(memoryPath);
    const sessionId = previous?.sessionId ?? input.sessionId;
    const name = input.name?.trim() || readIndexTitles(index).get(id) || previous?.name || id;
    let description = input.description?.trim();
    if (!description) {
      if (previous && normalizeContent(previous.content) === normalizeContent(content)) {
        description = previous.description;
      } else {
        description = summarizeMemoryContent(content);
      }
    }
    const entry: MemoryEntry = {
      id,
      name,
      description,
      type: input.type,
      content,
      modified: new Date().toISOString(),
      ...(sessionId ? { sessionId } : {}),
    };
    await saveMemory(memoryPath, index, entry, existing?.frontmatter ?? {});
    return { entry, status };
  });
}

/** Replace one literal span in the latest body, never an entire note reconstructed from a preview. */
export function patchMemory(
  memoryPath: string,
  input: { id: string; oldText: string; content: string; description?: string },
): Promise<MemoryEntry> {
  const id = input.id.trim();
  const { oldText, content: replacement } = input;
  if (!isMemoryId(id)) return Promise.reject(new Error("Invalid memory id"));
  if (!oldText.trim() || !replacement.trim()) return Promise.reject(new Error("Patch text must not be blank"));

  return withMemoryLock(memoryPath, async () => {
    const file = await readMemoryFile(memoryPath, id);
    if (!file?.entry) throw new Error(`No valid memory found for ${id}. Check the id before retrying.`);
    const previous = file.entry;
    const start = previous.content.indexOf(oldText);
    if (start < 0) throw new Error(`Text not found in ${id}. Read the current note before retrying.`);
    if (previous.content.indexOf(oldText, start + 1) !== -1) {
      throw new Error(`Multiple matches in ${id}. Include more surrounding text in old_text.`);
    }
    const content = (
      previous.content.slice(0, start) +
      replacement +
      previous.content.slice(start + oldText.length)
    ).trim();
    if (content === previous.content) throw new Error(`Patch would not change ${id}.`);

    const index = await readMemoryIndex(memoryPath);
    let description = input.description?.trim();
    if (!description) {
      if (!previous.description || previous.description === summarizeMemoryContent(previous.content)) {
        description = summarizeMemoryContent(content);
      } else {
        description = previous.description.replace(oldText, () => replacement.replace(/\s+/g, " "));
      }
    }
    const entry: MemoryEntry = {
      ...previous,
      name: readIndexTitles(index).get(id) ?? previous.name,
      description,
      content,
      modified: new Date().toISOString(),
    };
    await saveMemory(memoryPath, index, entry, file.frontmatter);
    return entry;
  });
}

async function saveMemory(memoryPath: string, index: string, entry: MemoryEntry, frontmatter: Record<string, unknown>) {
  await writeMemoryFile(memoryPath, entry, frontmatter);
  const next = upsertIndexLine(index, entry.id, formatIndexLine(entry));
  if (next !== index) await writeMemoryIndex(memoryPath, next);
}

/** Delete a memory file and its MEMORY.md line. Returns whether anything was removed. */
export function deleteMemory(memoryPath: string, id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!isMemoryId(trimmed)) return Promise.resolve(false);
  return withMemoryLock(memoryPath, async () => {
    const removedFile = await removeMemoryFile(memoryPath, trimmed);
    const index = await readMemoryIndex(memoryPath);
    const nextIndex = removeIndexLines(index, trimmed);
    if (nextIndex !== index) await writeMemoryIndex(memoryPath, nextIndex);
    return removedFile || nextIndex !== index;
  });
}

/**
 * Prefer a whole ID or title match, then token coverage, exact tokens and recency.
 */
export function searchMemory(entries: MemoryEntry[], { id, idPrefix, query }: MemoryQuery): MemoryEntry[] {
  const term = normalizeContent(query ?? "");
  const queryTokens = tokenize(term);
  if (term && !queryTokens.length) return [];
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
      score: scoreEntry(`${entry.id}\n${entry.name}\n${entry.description}\n${entry.content}`, queryTokens),
    }))
    .filter(({ score }) => score.matchedTokenCount > 0)
    .sort((left, right) => {
      if (left.exact !== right.exact) return left.exact ? -1 : 1;
      if (right.score.matchedTokenCount !== left.score.matchedTokenCount) {
        return right.score.matchedTokenCount - left.score.matchedTokenCount;
      }
      if (right.score.exactTokenCount !== left.score.exactTokenCount) {
        return right.score.exactTokenCount - left.score.exactTokenCount;
      }
      return right.entry.modified.localeCompare(left.entry.modified) || left.entry.id.localeCompare(right.entry.id);
    })
    .map(({ entry }) => entry);
}

// biome-ignore lint/plugin/no-tiny-function: exact lookup and duplicate detection must normalize identically
function normalizeContent(content: string): string {
  return content.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function tokenize(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .normalize("NFC")
        .toLowerCase()
        .split(/[^\p{L}\p{N}\p{M}]+/u)
        .filter(Boolean),
    ),
  );
}

/** Prefer context around a literal term, falling back to a partial match. */
export function memoryExcerpt(content: string, terms: ReadonlySet<string>, limit: number): string {
  const text = content.normalize("NFC").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  if (!terms.size) return `${text.slice(0, limit - 1).trimEnd()}…`;
  let hit: number | undefined;
  for (const match of text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    const word = match[0].toLowerCase();
    if (terms.has(word)) {
      hit = match.index;
      break;
    }
    if (hit === undefined) {
      for (const term of terms) {
        if (matchesMemoryToken(word, term)) {
          hit = match.index;
          break;
        }
      }
    }
  }
  const start = Math.max(0, (hit ?? 0) - 80);
  const prefix = start ? "…" : "";
  const end = start + limit - prefix.length;
  if (end >= text.length) return prefix + text.slice(start);
  return `${prefix}${text.slice(start, end - 1).trimEnd()}…`;
}

/** Match inflected forms in both directions without matching every query containing a one-letter word. */
// biome-ignore lint/plugin/no-tiny-function: rank and snippet selection must agree on partial matches
function matchesMemoryToken(word: string, query: string): boolean {
  return word.includes(query) || (word.length >= 2 && query.includes(word));
}

function scoreEntry(content: string, queryTokens: string[]): { matchedTokenCount: number; exactTokenCount: number } {
  const contentTokens = tokenize(content);
  if (contentTokens.length === 0) return { matchedTokenCount: 0, exactTokenCount: 0 };

  let matchedTokenCount = 0;
  let exactTokenCount = 0;
  for (const queryToken of queryTokens) {
    let matched = false;
    for (const contentToken of contentTokens) {
      if (contentToken === queryToken) {
        matched = true;
        exactTokenCount += 1;
        break;
      }
      if (matchesMemoryToken(contentToken, queryToken)) {
        matched = true;
      }
    }
    if (matched) matchedTokenCount += 1;
  }

  return { matchedTokenCount, exactTokenCount };
}
