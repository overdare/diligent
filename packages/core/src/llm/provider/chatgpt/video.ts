// @summary Let Astra select intervals from approved Codex Apps uploads without saving media in history.
import { z } from "zod";
import type { OpenAIOAuthTokens } from "../../../auth/types";
import { toToolInputSchema } from "../../../tool/input-schema";
import type { Tool } from "../../../tool/types";
import type { Message } from "../../../types";
import type { StreamTurnScope } from "../../turn-scope";
import type { FunctionToolDefinition } from "../../types";
import { hasPendingVideo, type PrepareVideo, takeVideoInput } from "../openai/video";
import { VideoConnector } from "./video-connector";

const name = "video_view";
const key = Symbol("subscription-video");
const dimension = z.number().int().min(16).max(2048);
const parameters = z.object({
  video: z.string().describe("The attached video label, e.g. video_1."),
  start: z.number().nonnegative().optional().describe("Start in seconds, inclusive."),
  end: z.number().positive().optional().describe("End in seconds, exclusive."),
  fps: z
    .number()
    .positive()
    .max(60)
    .optional()
    .describe("Use sparse frames for an overview and denser frames for precise timing."),
  resolution: z
    .union([dimension, z.object({ width: dimension, height: dimension })])
    .optional()
    .describe("Maximum short edge or exact frame size in pixels."),
  modalities: z
    .array(z.enum(["frames", "audio"]))
    .max(2)
    .describe("Request frames, audio or both. Use [] for metadata only."),
  cursor: z.string().max(96).optional().describe("For pagination, copy next_cursor and keep other settings unchanged."),
});
type Part =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "auto" }
  | { type: "input_audio"; audio_url: string };

export interface SubscriptionVideo {
  definition: FunctionToolDefinition;
  labels: ReadonlyMap<Message, readonly string[]>;
  outputs: ReadonlyMap<string, readonly Part[]>;
}

function createSession(getTokens: () => OpenAIOAuthTokens, model: string, scope: StreamTurnScope) {
  const connector = new VideoConnector(getTokens, model);
  const labels = new Map<Message, string[]>();
  const sources = new Map<string, string>();
  const outputs = new Map<string, Part[]>();
  const tasks = new Map<Message, Promise<void>>();
  let available: Promise<boolean> | undefined;
  let inlineBytes = 0;
  const tool: Tool<typeof parameters> = {
    name,
    parameters,
    preserveEmptyArgs: ["modalities"],
    description:
      "Inspect an attached video with Video Understanding. Use this instead of local tools for the attached clip. Select only relevant frames and audio and verify timestamps. Follow next_cursor for another page.",
    async execute({ video, ...args }, ctx) {
      const source_ref = sources.get(video);
      if (!source_ref) return { output: "Choose a video attached to this turn.", metadata: { error: true } };
      if (args.end !== undefined && args.end <= (args.start ?? 0))
        return { output: "End must be later than start.", metadata: { error: true } };
      const parts: Part[] = [];
      let bytes = 0;
      try {
        const content = await connector.view({ ...args, source_ref }, ctx.signal);
        for (const item of content) {
          if (item.type === "text") {
            parts.push({ type: "input_text", text: item.text.replaceAll(source_ref, video) });
            continue;
          }
          bytes += item.data.length;
          if (inlineBytes + bytes > 12 * 1024 * 1024)
            return {
              output: "Video media limit reached. Request a shorter segment with fewer frames.",
              metadata: { error: true },
            };
          const url = `data:${item.mimeType};base64,${item.data}`;
          if (item.type === "image") parts.push({ type: "input_image", image_url: url, detail: "auto" });
          else parts.push({ type: "input_audio", audio_url: url });
        }
      } catch {
        ctx.signal.throwIfAborted();
        return {
          output:
            "Video Understanding could not read the requested interval. Try a shorter interval or a supported MP4 or WebM.",
          metadata: { error: true },
        };
      }
      inlineBytes += bytes;
      outputs.set(ctx.toolCallId, parts);
      const frames = parts.filter((p) => p.type === "input_image").length;
      const audio = parts.some((p) => p.type === "input_audio");
      return {
        output: `${video}: ${frames} frames${audio ? " and audio" : ""} returned by Video Understanding for this turn.`,
      };
    },
  };
  const definition: FunctionToolDefinition = {
    kind: "function",
    name,
    description: tool.description,
    inputSchema: toToolInputSchema(tool),
  };
  return {
    value: {
      tool,
      definition,
      labels,
      outputs,
      tasks,
      async prepare(message: Message, prepare: PrepareVideo, signal?: AbortSignal) {
        available ??= connector.available(signal).catch(() => {
          signal?.throwIfAborted();
          // An unreachable inventory never grants upload permission.
          return false;
        });
        if (!(await available)) return;
        await prepare(
          "https://chatgpt.com",
          async (file) => {
            const source = await connector.upload(file, signal);
            const label = `video_${sources.size + 1}`;
            sources.set(label, source);
            const existing = labels.get(message);
            if (existing) existing.push(label);
            else labels.set(message, [label]);
          },
          signal,
        );
      },
    },
    async dispose() {
      scope.providerTools = undefined;
      await Promise.allSettled(tasks.values());
      await connector.dispose();
      outputs.clear();
      sources.clear();
    },
  };
}

export async function subscriptionVideo(
  getTokens: () => OpenAIOAuthTokens,
  model: string,
  messages: Message[],
  scope: StreamTurnScope,
  signal?: AbortSignal,
): Promise<SubscriptionVideo | undefined> {
  if (!scope.providerTools && !messages.some(hasPendingVideo)) return;
  const state = scope.getOrCreate(key, () => createSession(getTokens, model, scope));
  for (const message of messages) {
    if (message.role !== "user") continue;
    const prepare = takeVideoInput(message);
    if (prepare) state.tasks.set(message, state.prepare(message, prepare, signal));
    const task = state.tasks.get(message);
    if (task) await task;
  }
  if (!state.labels.size) return;
  scope.providerTools = [state.tool];
  return state;
}
