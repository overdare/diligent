// @summary Exercise local video approval, bounded sample extraction and tool visibility.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VideoInspectionFn } from "@diligent/core/provider-contract";
import { buildDefaultTools } from "../../src/tools/defaults";
import { createReadVideoTool } from "../../src/tools/read-video";

const ctx = { toolCallId: "video", signal: new AbortController().signal, abort() {} };
const inspect: VideoInspectionFn = async () => {
  throw new Error("Unexpected provider call");
};

test("does not advertise native video without a provider binding or when disabled", async () => {
  for (const options of [{}, { inspectVideo: inspect, toolsConfig: { builtin: { read_video: false } } }]) {
    const { tools } = await buildDefaultTools({ cwd: tmpdir(), pluginDiscovery: "explicit", ...options });
    expect(tools.some((tool) => tool.name === "read_video")).toBe(false);
  }
});

test("a rejected video does not reach the decoder or provider", async () => {
  let aborted = false;
  const tool = createReadVideoTool(inspect, { approve: async () => "reject" });
  const result = await tool.execute(
    { file_path: join(tmpdir(), "private.mp4"), question: "Describe it" },
    {
      ...ctx,
      abort: () => {
        aborted = true;
      },
    },
  );
  expect(result.metadata).toMatchObject({ denial: { source: "user" } });
  expect(aborted).toBe(true);
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(!ffmpeg || !Bun.which("ffprobe"))(
  "samples a real clip at the requested times, crops before scaling, and limits inline audio and frames",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "video-test-"));
    try {
      const file = join(dir, "a clip.mp4");
      execFileSync(ffmpeg!, [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=160x90:d=2:r=10,drawbox=x=80:y=0:w=80:h=90:c=blue:t=fill:enable=gte(t\\,1)",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        file,
      ]);
      const inspectVideo: VideoInspectionFn = async (question, source) => {
        expect(question).toBe("When?");
        expect(source.metadata).toMatchObject({ width: 160, height: 90, source_fps: 10, has_audio: true });
        const interval = {
          start_seconds: 0.5,
          end_seconds: 3,
          modalities: ["frames", "audio"] as ("frames" | "audio")[],
        };
        const data = await source.read({
          ...interval,
          frames: { fps: 2, crop: { x: 80, y: 0, width: 80, height: 90 }, size: { width: 32, height: 32 } },
        });
        if (typeof data === "string") throw new Error(data);
        expect(data.frames?.map((f) => f.timestamp_seconds)).toEqual([0.5, 1, 1.5]);
        const colors = data.frames!.map((frame) => {
          const input = Buffer.from(frame.image_url.split(",")[1]!, "base64");
          const bytes = execFileSync(
            ffmpeg!,
            ["-loglevel", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
            { input },
          );
          expect(bytes.length).toBe(32 * 32 * 3);
          return bytes[0]! > bytes[2]! ? "red" : "blue";
        });
        expect(colors).toEqual(["red", "blue", "blue"]);
        expect(data.audio?.start_seconds).toBe(0.5);
        const wav = Buffer.from(data.audio!.audio_url.split(",")[1]!, "base64");
        expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
        expect(wav.length).toBeGreaterThan(48000);
        expect(await source.read({ ...interval, frames: { fps: 1000 } })).toMatch(/limit|fewer/i);
        expect(
          await source.read({ ...interval, frames: { fps: 1, crop: { x: 160, y: 0, width: 5, height: 10 } } }),
        ).toMatch(/crop/i);
        return { text: "Blue at 1s", reads: 1, inputTokens: 30, outputTokens: 5 };
      };
      const { tools } = await buildDefaultTools({
        cwd: dir,
        pluginDiscovery: "explicit",
        inspectVideo,
        host: { approve: async () => "once" },
      });
      const result = await tools
        .find((tool) => tool.name === "read_video")!
        .execute({ file_path: file, question: "When?" }, ctx);
      expect(result.output).toBe("Blue at 1s");
      expect(result.metadata).toMatchObject({ reads: 1, inputTokens: 30, outputTokens: 5 });
      expect(JSON.stringify(result)).not.toContain("base64");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
