// @summary Recognize user-pasted video paths before hooks; grant upload only for the current message.
import { open, realpath, stat } from "node:fs/promises";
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

// Accept Explorer's Copy as path and quoted paths with spaces, but not URL path components.
function pathsIn(text: string) {
  const paths = new Set<string>();
  const pattern = /(?:^|[\s(])(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|((?:[a-z]:[\\/]|\/(?!\/))[^\s"'`<>]+))/gi;
  for (const match of text.matchAll(pattern)) {
    const path = match[1] ?? match[2] ?? match[3] ?? match[4]!.replace(/[),.;:!?]+$/, "");
    if (isAbsolute(path) && !/^[\\/]{2}/.test(path) && formats[extname(path).toLowerCase()]) paths.add(path);
  }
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
  originalText: string,
  model: ModelRef,
  threadId: string,
  confirm: ThreadHandlersContext["confirmVideoUpload"],
) {
  if (!confirm || !supportsHostedVideo(model)) return;
  const paths = pathsIn(originalText);
  if (model.provider === "chatgpt") {
    for (const path of paths) {
      if (!/\.(mp4|webm)$/i.test(path)) paths.delete(path);
    }
  }
  if (!paths.size) return;
  const originalContent = message.content;
  bindVideoInput(message, async (origin, upload, signal) => {
    // Queued steering can be edited before the agent consumes it. Never upload a removed path.
    let current = paths;
    if (message.content !== originalContent) {
      if (typeof message.content === "string") current = pathsIn(message.content);
      else
        current = pathsIn(
          message.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n"),
        );
    }
    for (const candidate of current) {
      signal?.throwIfAborted();
      const path = await realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (!path || !(await stat(path)).isFile()) continue;
      const extension = extname(path).toLowerCase();
      const mediaType = formats[extension];
      if (!mediaType || (model.provider === "chatgpt" && extension !== ".mp4" && extension !== ".webm")) continue;
      const file = await open(path, "r");
      try {
        const { size, mtimeMs } = await file.stat();
        if (size > 512 * 1024 * 1024) throw new Error("Video exceeds the 512 MiB upload limit.");
        const head = Buffer.alloc(12);
        if (size < 12 || (await file.read(head, 0, 12, 0)).bytesRead !== 12 || !matchesContainer(head, extension))
          throw new Error("The file does not match its video format.");
        if (!(await confirm(threadId, path, size, origin, model.provider === "chatgpt", signal)))
          throw new Error("Video upload cancelled.");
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
  });
}
