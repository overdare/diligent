// @summary Ask the active provider about a local video without uploading its container or persisting media.

import { realpath, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import type { VideoInspectionFn } from "@diligent/core/provider-contract";
import type { Tool } from "@diligent/core/tool-contract";
import { z } from "zod";
import { type RuntimeToolHost, requestToolApprovalOutcome, resolveRejectedApproval } from "./capabilities";
import { openVideoSource } from "./video-source";

const parameters = z.object({
  file_path: z.string().describe("Absolute path to the local video the user wants inspected"),
  question: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe("A self-contained question. Include a time range if known and ask for timestamps."),
});
const extensions = [".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".wmv"];

export function createReadVideoTool(inspect: VideoInspectionFn, host?: RuntimeToolHost): Tool<typeof parameters> {
  return {
    name: "read_video",
    description:
      "Inspect a trusted local video with native video understanding. Use for motion, speech, sounds or timing. The provider can request frames and audio across the clip. Ask one focused question; each inspection makes separate billable requests.",
    parameters,
    async execute({ file_path, question }, ctx) {
      if (!isAbsolute(file_path) || !extensions.includes(extname(file_path).toLowerCase())) {
        return {
          output: "Provide an absolute MP4, MOV, M4V, MKV, WebM, AVI or WMV file path.",
          metadata: { error: true },
        };
      }
      const approval = await requestToolApprovalOutcome(
        host,
        {
          permission: "execute",
          toolName: "read_video",
          description: `Decode ${file_path} locally and send requested frames and audio to the selected provider (billable).`,
          details: { file_path, question },
        },
        { signal: ctx.signal, rememberApproval: false },
      );
      if (approval.decision === "reject") return resolveRejectedApproval(approval, ctx);
      const lifetime = new AbortController();
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(180_000), lifetime.signal]);
      try {
        const file = await realpath(file_path);
        if (!(await stat(file)).isFile()) throw new Error("Choose a regular video file.");
        ctx.onUpdate?.("Reading video metadata");
        const source = await openVideoSource(file, signal);
        ctx.onUpdate?.("Inspecting video");
        const { text, ...metadata } = await inspect(question, source, signal);
        return { output: text, metadata };
      } catch (error) {
        ctx.signal.throwIfAborted();
        let reason = "Unable to inspect the video.";
        if (signal.aborted) reason = "Inspection timed out.";
        else if (error instanceof Error) reason = error.message;
        return { output: `Video inspection failed: ${reason}`, metadata: { error: true } };
      } finally {
        lifetime.abort();
      }
    },
  };
}
