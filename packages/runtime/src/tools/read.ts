// @summary Read file with binary detection and line numbers

import type { Tool, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import { isAbsolute, stripExtendedLengthPrefix } from "../util/path";
import { readFilePage } from "./read-page";
import { createTextRenderPayload, summarizeRenderText } from "./render-payload";

const ReadParams = z.object({
  file_path: z.string().describe("The absolute path to the file to read"),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Line number to start reading from (1-indexed). Only provide for large files"),
  limit: z.number().int().positive().optional().describe("Maximum number of lines to read. Default: 2000"),
  page: z
    .object({
      format: z.enum(["text", "json"]),
      pointer: z.string().max(16_384).optional().describe("JSON Pointer to select; defaults to the document root"),
      cursor: z.string().min(1).max(128).optional().describe("Continuation returned for the same file and selection"),
    })
    .strict()
    .optional()
    .describe("Read one bounded page instead of numbered lines; omit cursor for the first page"),
});

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".webp",
  ".svg",
  ".wasm",
  ".zip",
  ".gz",
  ".tar",
  ".bz2",
  ".7z",
  ".rar",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".o",
  ".a",
  ".mp3",
  ".mp4",
  ".avi",
  ".mov",
  ".wav",
  ".flac",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".class",
  ".pyc",
  ".pyo",
]);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const DEFAULT_LIMIT = 2000;

/** Host-only: request complete unnumbered text with this byte cap; only a complete text result carries the marker. */
export const RAW_TEXT_READ = Symbol("rawTextRead");
/** The original is already on disk. Nested history does not need a second spill of the page. */
export const FILE_PAGE_READ = Symbol("filePageRead");

function extensionOf(filePath: string): string | null {
  const dotIdx = filePath.lastIndexOf(".");
  if (dotIdx === -1) return null;
  return filePath.slice(dotIdx).toLowerCase();
}

function isBinaryByExtension(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return ext !== null && BINARY_EXTENSIONS.has(ext);
}

function isImageExtension(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return ext !== null && IMAGE_EXTENSIONS.has(ext);
}

function isBinaryByContent(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let nullCount = 0;
  for (const byte of bytes) {
    if (byte === 0) nullCount++;
  }
  return nullCount / bytes.length > 0.3;
}

function formatLineNumber(lineNum: number, maxLineNum: number): string {
  const width = String(maxLineNum).length;
  return `${String(lineNum).padStart(width)}\t`;
}

function binaryReadResult(filePath: string, size: number, rawTextRequested: boolean): ToolResult {
  const suffix = isImageExtension(filePath) ? " Use the read_image tool to view this image." : "";
  const output = `Binary file (${size} bytes). Cannot display contents.${suffix}`;
  return {
    output,
    ...(rawTextRequested ? { metadata: { error: true } } : {}),
    render: {
      inputSummary: summarizeRenderText(filePath),
      outputSummary: summarizeRenderText(output),
      blocks: [{ type: "text", title: filePath, text: output }],
    },
  };
}

export function createReadTool(): Tool<typeof ReadParams> {
  return {
    name: "read",
    description: "Read a file with line numbers, or page through UTF-8 text and JSON, including saved tool output.",
    parameters: ReadParams,
    preserveEmptyArgs: ["page"],
    supportParallel: true,
    async execute(args, ctx): Promise<ToolResult & { [RAW_TEXT_READ]?: true; [FILE_PAGE_READ]?: true }> {
      const file_path = stripExtendedLengthPrefix(args.file_path);
      const { offset, limit } = args;
      if (!isAbsolute(file_path)) {
        const output = `Error: file_path must be absolute: ${file_path}`;
        return { output, render: createTextRenderPayload(undefined, output, true), metadata: { error: true } };
      }

      // 1. Check file exists
      const file = Bun.file(file_path);
      if (!(await file.exists())) {
        const output = `Error: File not found: ${file_path}`;
        return { output, render: createTextRenderPayload(undefined, output, true), metadata: { error: true } };
      }
      const rawLimit = RAW_TEXT_READ in ctx ? ctx[RAW_TEXT_READ] : undefined;
      if (typeof rawLimit === "number" && file.size > rawLimit) {
        return { output: `File exceeds the ${rawLimit} byte limit: ${file_path}`, metadata: { error: true } };
      }

      // 2. Binary detection by extension
      if (isBinaryByExtension(file_path))
        return binaryReadResult(file_path, file.size, args.page !== undefined || typeof rawLimit === "number");

      if (args.page) {
        if (offset !== undefined || limit !== undefined || rawLimit !== undefined)
          return { output: "Cannot combine page mode with line or module reads.", metadata: { error: true } };
        try {
          return { output: await readFilePage(file_path, args.page, ctx.signal), [FILE_PAGE_READ]: true };
        } catch (error) {
          return {
            output: `Error reading file page: ${error instanceof Error ? error.message : String(error)}`,
            metadata: { error: true },
          };
        }
      }

      // 3. Binary detection by content sampling
      try {
        const sample = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
        if (isBinaryByContent(sample)) return binaryReadResult(file_path, file.size, typeof rawLimit === "number");
      } catch {
        // If content check fails, continue as text
      }

      // 4. Read file content
      let content: string;
      try {
        content = await file.text();
      } catch (err) {
        const output = `Error reading file: ${err instanceof Error ? err.message : String(err)}`;
        return {
          output,
          render: createTextRenderPayload(undefined, output, true),
          metadata: { error: true },
        };
      }
      if (typeof rawLimit === "number" && offset === undefined && limit === undefined) {
        return { output: content, [RAW_TEXT_READ]: true };
      }

      // 5. Apply offset/limit
      const allLines = content.split("\n");
      const startLine = offset ? offset - 1 : 0; // convert 1-indexed to 0-indexed
      const maxLines = limit ?? DEFAULT_LIMIT;
      const selectedLines = allLines.slice(startLine, startLine + maxLines);
      const totalLines = allLines.length;

      // 6. Prepend line numbers (cat -n format)
      const maxLineNum = startLine + selectedLines.length;
      const numbered = selectedLines.map((line, i) => formatLineNumber(startLine + i + 1, maxLineNum) + line);

      let output = numbered.join("\n");

      // Add truncation note if applicable
      if (startLine + maxLines < totalLines) {
        output += `\n\n... (showing lines ${startLine + 1}-${startLine + selectedLines.length} of ${totalLines} total)`;
      }

      return {
        output,
        render: {
          inputSummary: summarizeRenderText(file_path),
          outputSummary: `${selectedLines.length} line${(selectedLines.length) === 1 ? "" : "s"} read`,
          blocks: [
            {
              type: "file",
              filePath: file_path,
              content,
              offset,
              limit: maxLines,
            },
          ],
        },
        truncateDirection: "head",
      };
    },
  };
}
