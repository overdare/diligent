// @summary Stateless Responses video inspection. Media and encrypted replay live only for one question.
import OpenAI from "openai";
import { z } from "zod";

const dimensions = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });
const interval = z.object({
  start_seconds: z.number().nonnegative(),
  end_seconds: z.number().positive(),
  modalities: z.array(z.enum(["frames", "audio"])).min(1),
  frames: z
    .object({
      fps: z.number().positive(),
      size: dimensions.nullish(),
      crop: dimensions.extend({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }).nullish(),
    })
    .nullish(),
});

export interface VideoMedia {
  frames?: { timestamp_seconds: number; image_url: string }[];
  audio?: { start_seconds: number; audio_url: string };
}

export interface VideoSource {
  metadata: { duration_seconds: number; width: number; height: number; source_fps: number; has_audio: boolean };
  /** A diagnostic must be safe to send to the provider. Never include paths or raw decoder errors. */
  read(request: z.infer<typeof interval>): Promise<VideoMedia | string>;
}

export type VideoInspectionFn = (
  question: string,
  source: VideoSource,
  signal: AbortSignal,
) => Promise<{
  text: string;
  reads: number;
  inputTokens: number;
  outputTokens: number;
}>;

const responseSchema = z.object({
  status: z.string(),
  output: z.array(z.looseObject({ type: z.string() })),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish(),
});
const message = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional(), refusal: z.string().optional() })),
});
const videoId = "clip";
const maxCalls = 8;

export async function inspectOpenAIVideo(
  client: OpenAI,
  model: string,
  question: string,
  source: VideoSource,
  signal: AbortSignal,
) {
  const input: unknown[] = [
    {
      role: "user",
      content: [
        { type: "input_text", text: question },
        { type: "input_video_reference", execution: "client", video_id: videoId },
      ],
    },
  ];
  let calls = 0;
  let reads = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  while (true) {
    signal.throwIfAborted();
    // The pinned SDK does not yet type the video items. Use its authenticated JSON transport.
    const payload = await client
      .post<unknown>("/responses", {
        signal,
        body: {
          model,
          input,
          store: false,
          include: ["reasoning.encrypted_content"],
          parallel_tool_calls: false,
          tools: [{ type: "video_read", execution: "client" }],
          max_output_tokens: 4096,
        },
      })
      .catch((error: unknown) => {
        signal.throwIfAborted();
        // Provider errors may echo inline data or credentials. Never copy them into the transcript.
        const status = error instanceof OpenAI.APIError && error.status ? ` (HTTP ${error.status})` : "";
        throw new Error(`Video provider request failed${status}. Check access to video_read.`);
      });
    const parsed = responseSchema.safeParse(payload);
    if (!parsed.success || parsed.data.status !== "completed") throw new Error("Video inspection did not complete.");
    const response = parsed.data;
    inputTokens += response.usage?.input_tokens ?? 0;
    outputTokens += response.usage?.output_tokens ?? 0;
    const pending = response.output.filter(
      (item) => item.type === "video_metadata_call" || item.type === "video_read_call",
    );
    if (!pending.length) {
      const parts = response.output
        .filter((item) => item.type === "message")
        .flatMap((item) => message.parse(item).content);
      const text = parts
        .map((part) => (part.type === "output_text" ? part.text : part.refusal))
        .filter(Boolean)
        .join("\n");
      if (!text) throw new Error("Video inspection returned no answer.");
      if (!reads) throw new Error("The model did not inspect any video media.");
      return { text, reads, inputTokens, outputTokens };
    }
    calls += pending.length;
    if (calls > maxCalls) throw new Error("Video inspection reached its call limit. Ask about a shorter interval.");
    // Replay the whole output, including reasoning and frame compression, before any results.
    for (const call of pending) {
      if (
        call.video_id !== videoId ||
        call.file_id != null ||
        typeof call.call_id !== "string" ||
        !call.call_id ||
        (call.execution !== "client" && !(call.type === "video_read_call" && call.execution == null)) ||
        (call.type === "video_read_call" && call.status !== "completed")
      )
        throw new Error("Unexpected video call or unknown reference.");
      call.execution = "client";
    }
    input.push(...response.output);
    for (const call of pending) {
      signal.throwIfAborted();
      if (call.type === "video_metadata_call") {
        input.push({
          type: "video_metadata_call_output",
          execution: "client",
          call_id: call.call_id,
          output: source.metadata,
        });
        continue;
      }
      const request = interval.safeParse(call);
      let output: VideoMedia | string = "Specify a valid time range, modalities and frame options.";
      if (request.success) output = await source.read(request.data);
      if (typeof output !== "string") reads++;
      input.push({
        type: "video_read_call_output",
        execution: "client",
        call_id: call.call_id,
        status: "completed",
        output,
      });
    }
  }
}
