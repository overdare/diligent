// @summary Builds the Project Memory system prompt section from the MEMORY.md index within line and token budgets
import type { DiligentConfig } from "../config/schema";
import { MEMORY_INDEX_HEADER, readStartupMemoryIndex } from "./store";

/** Claude Code loads the same number of MEMORY.md lines at session start. */
const DEFAULT_MAX_INDEX_LINES = 200;
const DEFAULT_INJECTION_BUDGET = 8192;

export type MemoryInjectionConfig = Pick<
  NonNullable<DiligentConfig["memory"]>,
  "enabled" | "injectionBudget" | "maxItems"
>;

/**
 * Build the "Project Memory" section: the memory directory and the leading MEMORY.md lines that fit
 * `maxLines` and the token budget (chars/4 estimation). Memory files themselves are read on demand.
 */
export function buildMemorySection(
  index: string,
  memoryPath: string,
  budgetTokens = DEFAULT_INJECTION_BUDGET,
  maxLines = DEFAULT_MAX_INDEX_LINES,
): string {
  const trimmed = index.trimEnd();
  if (!trimmed || trimmed === MEMORY_INDEX_HEADER) return "";
  const lines = trimmed.split(/\r?\n/);

  const header = [
    "## Project Memory",
    `Memory directory: ${memoryPath}`,
    "This is a snapshot of MEMORY.md from session start. Later changes and deletions take precedence. Check the current note before relying on it. Do not use a deleted note.",
    "",
    "",
  ].join("\n");
  const budgetChars = budgetTokens * 4 - header.length;
  if (lines.length <= maxLines && trimmed.length + 1 <= budgetChars) return `${header}${lines.join("\n")}\n`;

  const included: string[] = [];
  let remaining = budgetChars;
  let note = continuationNote(lines.length);
  for (const line of lines) {
    if (included.length >= maxLines) break;
    const nextNote = continuationNote(lines.length - included.length - 1);
    if (line.length + 1 + nextNote.length > remaining) break;
    included.push(line);
    remaining -= line.length + 1;
    note = nextNote;
  }
  if (!included.some((line) => line.trim() && line !== MEMORY_INDEX_HEADER)) return "";
  return `${header}${included.join("\n")}${note}\n`;
}

function continuationNote(omittedLines: number): string {
  if (!omittedLines) return "";
  return `\n\n(MEMORY.md: ${omittedLines} more ${omittedLines === 1 ? "line is" : "lines are"} not shown.)`;
}

/** Omit project memory when injection is disabled or the index is unavailable. */
export async function loadMemorySection(
  memoryPath: string,
  config: MemoryInjectionConfig | undefined,
): Promise<string> {
  if (config?.enabled === false) return "";
  const index = await readStartupMemoryIndex(memoryPath);
  if (!index) return "";
  return buildMemorySection(index, memoryPath, config?.injectionBudget, config?.maxItems);
}
