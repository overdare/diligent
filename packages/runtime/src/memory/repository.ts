// @summary Single owner of memory mutations and lookup shared by agent tools and client RPC
import { createHash } from "node:crypto";
import {
  allocateMemoryId,
  formatIndexLine,
  INDEX_LINK_PATTERN,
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
  revision?: string;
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
    if (input.revision) {
      if (!requestedId) throw new Error("A reviewed change requires an id");
      checkRevision(id, existing, index, input.revision);
      if (!existing) throw new Error("Cannot reconstruct a missing memory from its index.");
    }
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
    await writeMemoryFile(memoryPath, entry, existing?.frontmatter ?? {});
    await writeMemoryIndex(memoryPath, upsertIndexLine(index, id, formatIndexLine(entry)));
    return { entry, status };
  });
}

/** Delete a memory file and its MEMORY.md line. Returns whether anything was removed. */
export function deleteMemory(memoryPath: string, id: string, revision?: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!isMemoryId(trimmed)) return Promise.resolve(false);
  return withMemoryLock(memoryPath, async () => {
    const index = await readMemoryIndex(memoryPath);
    if (revision) checkRevision(trimmed, await readMemoryFile(memoryPath, trimmed), index, revision);
    const removedFile = await removeMemoryFile(memoryPath, trimmed);
    const nextIndex = removeIndexLines(index, trimmed);
    if (nextIndex !== index) await writeMemoryIndex(memoryPath, nextIndex);
    return removedFile || nextIndex !== index;
  });
}

/**
 * Find entries by exact id, id prefix, and/or query tokens matched against name, description, and content.
 * Query matches are ordered by matched token count, then exact token matches, then recency.
 */
export function searchMemory(entries: MemoryEntry[], { id, idPrefix, query }: MemoryQuery): MemoryEntry[] {
  const queryTokens = tokenize(query);
  const hasQuery = Boolean(query?.trim());
  return entries
    .map((entry) => ({
      entry,
      score: scoreEntry(`${entry.name}\n${entry.description}\n${entry.content}`, queryTokens),
    }))
    .filter(({ entry, score }) => {
      if (id && entry.id !== id) return false;
      if (idPrefix && !entry.id.startsWith(idPrefix)) return false;
      if (hasQuery && score.matchedTokenCount === 0) return false;
      return true;
    })
    .sort((left, right) => {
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

function reviewRevision(id: string, file: MemoryFile | undefined, index: string): string {
  return createHash("sha256")
    .update(id)
    .update("\0")
    .update(index)
    .update("\0")
    .update(file?.source ?? "")
    .digest("hex");
}

function checkRevision(id: string, file: MemoryFile | undefined, index: string, revision: string): void {
  if (reviewRevision(id, file, index) !== revision)
    throw new Error("Memory or index changed; review again before writing.");
  if (file && !file.entry) throw new Error("Cannot modify an invalid memory during review.");
}

/** Inspect without taking the writer lock or creating files. Only a single-ID review grants a revision. */
export async function reviewMemory(memoryPath: string, id?: string) {
  if (id && !isMemoryId(id)) throw new Error("Invalid memory id");
  const index = await readMemoryIndex(memoryPath);
  const counts = new Map<string, number>();
  for (const line of index.split("\n")) {
    const key = INDEX_LINK_PATTERN.exec(line)?.[2];
    if (key && isMemoryId(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const keys = id ? [id] : [...new Set([...(await listMemoryFileIds(memoryPath)), ...counts.keys()])].sort();
  const seen = new Map<string, string>();
  const findings: string[] = [];
  let revision: string | undefined;
  for (const key of keys) {
    const file = await readMemoryFile(memoryPath, key);
    const links = counts.get(key) ?? 0;
    if (links > 1) findings.push(`${key}: duplicate index links`);
    if (!file) {
      findings.push(`${key}: missing file`);
    } else if (!file.entry) {
      findings.push(`${key}: invalid or missing memory type`);
    } else {
      if (!links) findings.push(`${key}: missing index link`);
      const fingerprint = `${file.entry.type}:${normalizeContent(file.entry.content)}`;
      const other = seen.get(fingerprint);
      if (other) findings.push(`${key}: same content as ${other}; compare scope before merging`);
      else seen.set(fingerprint, key);
    }
    if (id && (file?.entry || (!file && links))) revision = reviewRevision(id, file, index);
  }
  return { findings, revision };
}

/** Reconcile only this entry's index links. Never recreate a body or replace a hand-written title. */
export function repairMemoryIndex(memoryPath: string, id: string, revision: string): Promise<boolean> {
  if (!isMemoryId(id)) throw new Error("Invalid memory id");
  return withMemoryLock(memoryPath, async () => {
    const index = await readMemoryIndex(memoryPath);
    const file = await readMemoryFile(memoryPath, id);
    checkRevision(id, file, index, revision);
    let next: string;
    if (file?.entry) {
      next = upsertIndexLine(index, id, formatIndexLine(file.entry), true);
    } else {
      next = removeIndexLines(index, id);
    }
    if (next === index) return false;
    await writeMemoryIndex(memoryPath, next);
    return true;
  });
}

// biome-ignore lint/plugin/no-tiny-function: dedupe and description reuse must compare identically normalized content
function normalizeContent(content: string): string {
  return content.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenize(value: string | undefined): string[] {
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

function scoreEntry(content: string, queryTokens: string[]): { matchedTokenCount: number; exactTokenCount: number } {
  if (queryTokens.length === 0) return { matchedTokenCount: 0, exactTokenCount: 0 };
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
      // Single-character content tokens would match any query containing that character.
      if (contentToken.includes(queryToken) || (contentToken.length >= 2 && queryToken.includes(contentToken))) {
        matched = true;
      }
    }
    if (matched) matchedTokenCount += 1;
  }

  return { matchedTokenCount, exactTokenCount };
}
