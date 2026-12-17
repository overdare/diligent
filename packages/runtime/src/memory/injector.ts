// @summary Builds the Project Memory system prompt section from the MEMORY.md index within line and token budgets
import type { DiligentConfig } from "../config/schema";
import { INDEX_LINK_PATTERN, MEMORY_INDEX_HEADER, tryReadMemoryIndex } from "./store";

/** Claude Code loads the same number of MEMORY.md lines at session start. */
const DEFAULT_MAX_INDEX_LINES = 200;
const DEFAULT_INJECTION_BUDGET = 8192;

export type MemoryInjectionConfig = Pick<
  NonNullable<DiligentConfig["memory"]>,
  "enabled" | "injectionBudget" | "maxItems" | "startup"
>;

/** Stable groups, independent of selector order. Unrecognized Markdown stays in the ordinary group. */
function prioritizeLines(lines: string[], startup: NonNullable<MemoryInjectionConfig["startup"]>): string[] {
  const priorityIds = new Set(startup.priorityIds);
  const seen = new Set<string>();
  const exact: string[] = [];
  const prefixed: string[] = [];
  const ordinary: string[] = [];
  for (const line of lines) {
    const id = INDEX_LINK_PATTERN.exec(line)?.[2];
    if (!id) {
      ordinary.push(line);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    if (priorityIds.has(id)) exact.push(line);
    else if (startup.priorityPrefixes?.some((prefix) => id.startsWith(prefix))) prefixed.push(line);
    else ordinary.push(line);
  }
  return exact.concat(prefixed, ordinary);
}

/**
 * Build the "Project Memory" section: the memory directory and the selected MEMORY.md lines that fit
 * `maxLines` and the token budget (chars/4 estimation). Memory files themselves are read on demand.
 */
export function buildMemorySection(
  index: string,
  memoryPath: string,
  budgetTokens = DEFAULT_INJECTION_BUDGET,
  maxLines = DEFAULT_MAX_INDEX_LINES,
  startup?: MemoryInjectionConfig["startup"],
): string {
  const trimmed = index.trimEnd();
  if (!trimmed || trimmed === MEMORY_INDEX_HEADER) return "";
  const prioritized = startup && (startup.priorityIds?.length || startup.priorityPrefixes?.length);
  const source = trimmed.split(/\r?\n/);
  const lines = prioritized ? prioritizeLines(source, startup) : source;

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
    if (line.length + 1 + nextNote.length > remaining) {
      if (prioritized) continue;
      break;
    }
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

/** Read MEMORY.md and build the memory section, or "" when memory injection is disabled. */
export async function loadMemorySection(
  memoryPath: string,
  config: MemoryInjectionConfig | undefined,
): Promise<string> {
  if (config?.enabled === false) return "";
  const index = await tryReadMemoryIndex(memoryPath);
  if (!index) return "";
  return buildMemorySection(index, memoryPath, config?.injectionBudget, config?.maxItems, config?.startup);
}
