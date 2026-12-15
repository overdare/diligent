// @summary Decode bounded, client-requested video intervals with local ffprobe and ffmpeg processes.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { VideoMedia, VideoSource } from "@diligent/core/provider-contract";
import { z } from "zod";

const run = promisify(execFile);
const inputFlags = [
  "-v",
  "error",
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf",
];
const probeSchema = z.object({
  format: z.object({ duration: z.coerce.number().positive() }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      index: z.number().int().nonnegative(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      avg_frame_rate: z.string().optional(),
      r_frame_rate: z.string().optional(),
      sample_aspect_ratio: z.string().optional(),
      disposition: z.object({ attached_pic: z.number() }),
      side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
    }),
  ),
});

function ratio(value?: string) {
  const [a, b] = (value ?? "").split(/[/:]/).map(Number);
  return a && b && a > 0 && b > 0 ? a / b : undefined;
}

const maxBytes = 32 * 1024 * 1024;
const maxPixels = 40_000_000;
const smaller = "Video read limit exceeded. Request fewer frames, smaller dimensions or a shorter interval.";
const jpegEnd = Buffer.from([0xff, 0xd9]);

export async function openVideoSource(path: string, signal: AbortSignal): Promise<VideoSource> {
  const ffprobe = Bun.which("ffprobe");
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffprobe || !ffmpeg) throw new Error("Install ffmpeg and ffprobe on PATH to inspect local videos.");
  const options = { windowsHide: true, timeout: 30_000, signal, encoding: "buffer" as const };
  const { stdout } = await run(
    ffprobe,
    [
      ...inputFlags,
      "-show_entries",
      "format=duration:stream=index,codec_type,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation",
      "-of",
      "json",
      path,
    ],
    { ...options, maxBuffer: 128 * 1024 },
  ).catch(() => {
    signal.throwIfAborted();
    throw new Error("Cannot open the video. Check the container and installed codecs.");
  });
  const { streams, format } = probeSchema.parse(JSON.parse(stdout.toString()));
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  const audio = streams.find((s) => s.codec_type === "audio");
  const rate = ratio(video?.avg_frame_rate) ?? ratio(video?.r_frame_rate);
  if (!video?.width || !video.height || !rate) throw new Error("The file needs a video track with a known frame rate.");
  const rotation = video.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0;
  if (rotation % 90 !== 0) throw new Error("Only right-angle video rotations are supported.");
  const displayWidth = Math.round(video.width * (ratio(video.sample_aspect_ratio) ?? 1));
  const [width, height] = rotation % 180 === 0 ? [displayWidth, video.height] : [video.height, displayWidth];
  if (width < 1 || width * height > 16_777_216) throw new Error("Unsupported source dimensions.");
  const metadata = { duration_seconds: format.duration, width, height, source_fps: rate, has_audio: !!audio };
  // All earlier reads are sent again on every stateless continuation.
  let remaining = maxBytes;
  let pixels = maxPixels;
  return {
    metadata,
    async read({ start_seconds: start, end_seconds, modalities, frames }) {
      signal.throwIfAborted();
      const end = Math.min(end_seconds, format.duration);
      if (!(start < end)) return "Choose a non-empty interval inside the clip.";
      if (modalities.includes("frames") !== !!frames) return "Specify frame options only when requesting frames.";
      const span = end - start;
      const result: VideoMedia = {};
      if (modalities.includes("audio") && audio) {
        if (span > 300 || span * 24000 * 2 > remaining * 0.75) return smaller;
        if (span < 0.0125) return "Request at least 12.5 milliseconds of audio.";
      }
      const decode = async (index: number, args: string[]) => {
        const { stdout } = await run(
          ffmpeg,
          [
            "-nostdin",
            ...inputFlags,
            "-ss",
            String(start),
            "-t",
            String(span),
            "-i",
            path,
            "-map",
            `0:${index}`,
            ...args,
            "pipe:1",
          ],
          { ...options, maxBuffer: Math.max(1, Math.floor(remaining * 0.75)) },
        );
        return stdout;
      };
      try {
        if (frames) {
          const crop = frames.crop ?? { x: 0, y: 0, width, height };
          if (crop.x + crop.width > width || crop.y + crop.height > height)
            return "Choose a crop inside the source display.";
          const size = frames.size ?? crop;
          const count = Math.ceil(span * frames.fps);
          const area = size.width * size.height;
          if (
            count > 96 ||
            frames.fps > 120 ||
            Math.max(size.width, size.height) > 4096 ||
            area > 4_194_304 ||
            count * area > pixels
          )
            return smaller;
          const filters = [`fps=${frames.fps}:start_time=0:round=up`];
          if (displayWidth !== video.width) filters.push(`scale=${width}:${height}`);
          if (frames.crop) filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`);
          filters.push(`scale=${size.width}:${size.height}`);
          const bytes = await decode(video.index, [
            "-vf",
            filters.join(","),
            "-frames:v",
            String(count),
            "-c:v",
            "mjpeg",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
          ]);
          result.frames = [];
          // The MJPEG encoder emits standalone JPEGs, with byte-stuffed entropy data and no thumbnails.
          for (let offset = 0; offset < bytes.length; ) {
            const last = bytes.indexOf(jpegEnd, offset);
            if (last < 0) return "The decoder returned an incomplete frame.";
            const timestamp_seconds = start + result.frames.length / frames.fps;
            if (timestamp_seconds >= end) break;
            const image_url = `data:image/jpeg;base64,${bytes.toString("base64", offset, last + 2)}`;
            remaining -= image_url.length;
            if (remaining < 0) return smaller;
            result.frames.push({ timestamp_seconds, image_url });
            offset = last + 2;
          }
          if (!result.frames.length) return "No frames available. Try a wider interval.";
          pixels -= result.frames.length * area;
        }
        if (modalities.includes("audio") && audio) {
          const wav = await decode(audio.index, ["-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", "-f", "wav"]);
          const data = wav.indexOf("data", 12);
          if (data < 0 || wav.length - data - 8 < 600) return "Not enough audio in this interval.";
          // A non-seekable output pipe leaves both RIFF sizes unspecified.
          wav.writeUInt32LE(wav.length - 8, 4);
          wav.writeUInt32LE(wav.length - data - 8, data + 4);
          const audio_url = `data:audio/wav;base64,${wav.toString("base64")}`;
          remaining -= audio_url.length;
          if (remaining < 0) return smaller;
          result.audio = { start_seconds: start, audio_url };
        }
        return result.frames || result.audio ? result : "This clip has no audio track.";
      } catch {
        signal.throwIfAborted();
        return "Could not decode the requested media. Try a shorter interval or smaller frames.";
      }
    },
  };
}
