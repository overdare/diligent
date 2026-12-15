// @summary Bound native media reads and keep the original video on the runtime host.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { VideoMedia, VideoSource } from "@diligent/core/provider-contract";
import { z } from "zod";
import macOS from "./video/macos.swift" with { type: "text" };
import windows from "./video/windows.ps1" with { type: "text" };

const run = promisify(execFile);
const maxBytes = 32 * 1024 * 1024;
const maxPixels = 40_000_000;
const smaller = "Video read limit exceeded. Request fewer frames, smaller dimensions or a shorter interval.";
const metadataSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  source_fps: z.number().positive(),
  duration_seconds: z.number().positive(),
  has_audio: z.boolean(),
});

// Only static bundled source enters the interpreter. No shell, user-supplied code or provider credentials.
async function decode(request: object, signal: AbortSignal, maxBuffer: number) {
  signal.throwIfAborted();
  const { SystemRoot, TEMP, TMP, HOME, TMPDIR } = process.env;
  const options = {
    signal,
    timeout: 45_000,
    windowsHide: true,
    maxBuffer,
    encoding: "utf8" as const,
    env: { SystemRoot, TEMP, TMP, HOME, TMPDIR, VIDEO_REQUEST: JSON.stringify(request) },
  };
  if (process.platform === "darwin") {
    return (await run("/usr/bin/swift", ["-suppress-warnings", "-e", macOS], options)).stdout;
  }
  if (process.platform === "win32" && SystemRoot) {
    const exe = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Use the system profile directories for WinRT and PowerShell, not the project or user PATH.
    const env: NodeJS.ProcessEnv = { ...options.env, WINDIR: SystemRoot, PATH: join(SystemRoot, "System32") };
    for (const key of [
      "ALLUSERSPROFILE",
      "APPDATA",
      "CommonProgramFiles",
      "COMPUTERNAME",
      "ComSpec",
      "HOMEDRIVE",
      "HOMEPATH",
      "LOCALAPPDATA",
      "NUMBER_OF_PROCESSORS",
      "OS",
      "PROCESSOR_ARCHITECTURE",
      "ProgramData",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramW6432",
      "PUBLIC",
      "SystemDrive",
      "USERDOMAIN",
      "USERNAME",
      "USERPROFILE",
    ]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    env.PSModulePath = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
    const args = ["-Mta", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windows];
    const worker = run(exe, args, { ...options, env });
    worker.child.stdin?.end();
    return (await worker).stdout;
  }
  throw new Error("Native video decoding requires macOS or Windows.");
}

export async function openVideoSource(path: string, signal: AbortSignal): Promise<VideoSource> {
  const raw = await decode({ path }, signal, 4096).catch(() => {
    signal.throwIfAborted();
    if (process.platform === "darwin")
      throw new Error("Cannot open video. Check the codec and install the Swift command line tools.");
    throw new Error("Cannot open video. Check Windows media features and installed codecs.");
  });
  const metadata = metadataSchema.parse(JSON.parse(raw));
  const { width, height, has_audio } = metadata;
  if (width * height > 16_777_216) throw new Error("Unsupported source dimensions.");
  // Earlier media is replayed on each stateless continuation. Only debit successful reads.
  let remaining = maxBytes;
  let pixels = maxPixels;
  return {
    metadata,
    async read({ start_seconds: start, end_seconds, modalities, frames }) {
      signal.throwIfAborted();
      const end = Math.min(end_seconds, metadata.duration_seconds);
      if (!(start < end)) return "Choose a non-empty interval inside the clip.";
      if (modalities.includes("frames") !== !!frames) return "Specify frame options only when requesting frames.";
      const span = end - start;
      const audio = modalities.includes("audio") && has_audio ? { start, end } : undefined;
      if (!frames && !audio) return "This clip has no audio track.";
      if (audio && span > 300) return smaller;
      if (audio && span < 0.0125) return "Request at least 12.5 milliseconds of audio.";
      const crop = frames?.crop ?? { x: 0, y: 0, width, height };
      const size = frames?.size ?? crop;
      const area = size.width * size.height;
      let timestamps: number[] | undefined;
      if (frames) {
        if (crop.x + crop.width > width || crop.y + crop.height > height)
          return "Choose a crop inside the source display.";
        const count = Math.ceil(span * frames.fps);
        if (
          count > 96 ||
          frames.fps > 120 ||
          Math.max(size.width, size.height) > 4096 ||
          area > 4_194_304 ||
          count * area > pixels
        )
          return smaller;
        timestamps = [];
        for (let i = 0; i < count; i++) {
          const time = start + i / frames.fps;
          if (time < end) timestamps.push(time);
        }
      }
      if (!remaining) return smaller;
      try {
        const output = await decode({ path, timestamps, crop, size, audio }, signal, remaining);
        const lines = output.trimEnd().split(/\r?\n/);
        if (lines.length !== (timestamps?.length ?? 0) + Number(!!audio))
          return "The decoder returned incomplete media.";
        const result: VideoMedia = {};
        let bytes = 0;
        if (timestamps) {
          result.frames = timestamps.map((timestamp_seconds, index) => {
            const image_url = `data:image/png;base64,${lines[index]}`;
            bytes += image_url.length;
            return { timestamp_seconds, image_url };
          });
        }
        if (audio) {
          const audio_url = `data:audio/wav;base64,${lines.at(-1)}`;
          bytes += audio_url.length;
          result.audio = { start_seconds: start, audio_url };
        }
        if (bytes > remaining) return smaller;
        remaining -= bytes;
        pixels -= (timestamps?.length ?? 0) * area;
        return result;
      } catch (error) {
        signal.throwIfAborted();
        // Only expose the worker's numeric stage, never paths or raw system diagnostics.
        const code = (error as NodeJS.ErrnoException).code;
        if (typeof code === "number" && code >= 10 && code <= 19)
          return `Could not decode the requested frames (stage ${code}). Try a shorter interval or smaller frames.`;
        if (typeof code === "number" && code >= 20 && code <= 29)
          return `Could not decode the audio (stage ${code}). Try a shorter interval or request frames only.`;
        return "Could not decode the requested media. Try a shorter interval or smaller frames.";
      }
    },
  };
}
