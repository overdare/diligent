// @summary Recognize user-pasted video paths before hooks; grant upload only for the current message.
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { bindVideoInput, type ModelRef, supportsHostedVideo } from "@diligent/core/provider-contract";
import type { UserMessage } from "../protocol/index";
import type { ThreadHandlersContext } from "./thread-handlers";

const formats: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
};

// A path is not itself permission to inspect a file. Match viewing requests outside
// filenames, and allow an explicit "video:" line for other languages or ambiguous prompts.
const viewingRequest =
  /\b(?:watch|view|inspect|review|analy[sz]e|describe|summari[sz]e|transcribe|listen|compare|frames?|timestamps?|what happens|when does|what changes)\b/i;
const fileOperation = /\b(?:delete|remove|rename|move|copy|convert|encode|filename|file path|source code|script)\b/i;
// Korean viewing cues (watch, analyze, summarize, timing, scenes, screen, sound, reference).
const koreanViewingRequest =
  /\ubd10\s*\uc918|\ubd10\s*\uc904|\ubd10\s*\ubd10|\ubd84\uc11d|\uc694\uc57d|\uba87\s*\ucd08|\uc7a5\uba74|\ud654\uba74|\uc18c\ub9ac|\uc601\uc0c1.{0,16}(?:\ubcf4\uace0|\ud655\uc778|\ucc38\uace0|\ucc98\ub7fc|\ub300\ub85c)/;
const koreanFileOperation =
  /\uc0ad\uc81c|\uc9c0\uc6cc|\uc774\ub984\s*\ubcc0\uacbd|\ubcf5\uc0ac|\ubcc0\ud658|\uc0dd\uc131\ud558\ub294\s*\ucf54\ub4dc/;

function pathsIn(text: string, subscription: boolean) {
  const paths = new Set<string>();
  let explicit: Set<string> | undefined;
  // Quoting is required for spaces. Do not match URL path components or network paths.
  const pattern = /(?:^|[\s(])(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|((?:[a-z]:[\\/]|\/(?!\/))[^\s"'`<>]+))/gi;
  const request = text.replace(/^<AttachedContext>[\s\S]*?<\/AttachedContext>/, "").replace(/```[\s\S]*?```/g, "");
  let intent = "";
  let last = 0;
  for (const match of request.matchAll(pattern)) {
    const path = match[1] ?? match[2] ?? match[3] ?? match[4]!.replace(/[),.;:!?]+$/, "");
    const extension = extname(path).toLowerCase();
    if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !formats[extension]) continue;
    if (subscription && extension !== ".mp4" && extension !== ".webm") continue;
    const before = request.slice(last, match.index);
    if (/(?:^|\n)[ \t]*video:[ \t]*$/i.test(before)) {
      explicit ??= new Set();
      explicit.add(path);
    }
    paths.add(path);
    intent += `${before} `;
    last = match.index + match[0].length;
  }
  if (explicit) return explicit;
  if (!paths.size) return paths;
  intent = (intent + request.slice(last)).trim();
  if (!intent) return paths;
  const viewing = viewingRequest.test(intent) || koreanViewingRequest.test(intent);
  if (!viewing || fileOperation.test(intent) || koreanFileOperation.test(intent)) paths.clear();
  return paths;
}

function matchesContainer(head: Buffer, extension: string) {
  switch (extension) {
    case ".mp4":
    case ".m4v":
    case ".mov":
      return ["ftyp", "moov", "mdat", "wide", "free"].includes(head.toString("latin1", 4, 8));
    case ".mkv":
    case ".webm":
      return head.readUInt32BE(0) === 0x1a45dfa3;
    case ".avi":
      return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "AVI ";
    case ".wmv":
      return head.readUInt32BE(0) === 0x3026b275;
    default:
      return false;
  }
}

export function prepareVideoInput(
  message: UserMessage,
  originalText: string | undefined,
  model: ModelRef,
  threadId: string,
  confirm: ThreadHandlersContext["confirmVideoUpload"],
) {
  if (!confirm || !supportsHostedVideo(model)) return;
  const subscription = model.provider === "chatgpt";
  // Turn starts use the pre-hook text. For queued steers defer detection until
  // injection, so an edit can add the first path as well as remove the last one.
  const initial = originalText === undefined ? undefined : pathsIn(originalText, subscription);
  if (initial?.size === 0) return;
  bindVideoInput(message, () => {
    let paths = initial;
    if (!paths) {
      let text: string;
      if (typeof message.content === "string") text = message.content;
      else {
        text = message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
      }
      paths = pathsIn(text, subscription);
    }
    if (!paths.size) return;
    return async (origin, upload, signal) => {
      for (const candidate of paths) {
        signal?.throwIfAborted();
        let path: string;
        let file: FileHandle;
        try {
          path = await realpath(candidate);
          if (!(await stat(path)).isFile()) continue;
          file = await open(path, "r");
        } catch (error) {
          if (
            ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ENAMETOOLONG"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            continue;
          throw error;
        }
        try {
          const extension = extname(path).toLowerCase();
          const mediaType = formats[extension];
          if (!mediaType || (subscription && extension !== ".mp4" && extension !== ".webm")) continue;
          const { size, mtimeMs } = await file.stat();
          if (size < 12 || size > 512 * 1024 * 1024) continue;
          const head = Buffer.alloc(12);
          if ((await file.read(head, 0, 12, 0)).bytesRead !== 12 || !matchesContainer(head, extension)) continue;
          if (!(await confirm(threadId, path, size, origin, subscription, signal))) continue;
          const currentFile = await file.stat();
          if (currentFile.size !== size || currentFile.mtimeMs !== mtimeMs)
            throw new Error("Video changed during confirmation. Send the message again.");
          const data = file.createReadStream({ start: 0, end: size - 1, autoClose: false });
          try {
            await upload({ extension, mediaType, data, size });
          } finally {
            data.destroy();
          }
        } finally {
          await file.close();
        }
      }
    };
  });
}
