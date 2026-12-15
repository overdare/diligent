// @summary Exercise local video approval, bounded sample extraction and tool visibility.
import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VideoInspectionFn } from "@diligent/core/provider-contract";
// @ts-expect-error -- file import yields a path string at runtime
import pngWasm from "@jsquash/png/codec/pkg/squoosh_png_bg.wasm" with { type: "file" };
import decodePng, { init as initPngDecode } from "@jsquash/png/decode";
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

test.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
  "samples a real clip at the requested times, crops before scaling, and limits inline audio and frames",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "video-test-"));
    try {
      // Synthetic H.264 + AAC. The right half turns blue at 1s; the left stays red.
      const file = join(dir, "녹화 'a clip'.mp4");
      await copyFile(join(import.meta.dir, "../fixtures/color-change.mp4"), file);
      await initPngDecode(await WebAssembly.compile(await Bun.file(pngWasm).arrayBuffer()));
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
        const colors: string[] = [];
        for (const frame of data.frames!) {
          expect(frame.image_url).toStartWith("data:image/png;base64,");
          const png = Uint8Array.fromBase64(frame.image_url.split(",")[1]!);
          const { width, height, data: pixels } = await decodePng(png.buffer);
          expect([width, height]).toEqual([32, 32]);
          colors.push(pixels[0]! > pixels[2]! ? "red" : "blue");
        }
        expect(colors).toEqual(["red", "blue", "blue"]);
        expect(data.audio?.start_seconds).toBe(0.5);
        const wav = Buffer.from(data.audio!.audio_url.split(",")[1]!, "base64");
        expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
        expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
        const bytesPerSecond = wav.readUInt32LE(wav.indexOf("fmt ") + 16);
        const payload = wav.indexOf("data") + 8;
        expect((wav.length - payload) / bytesPerSecond).toBeCloseTo(1.5, 1);
        expect(wav.subarray(payload).some((byte) => byte !== 0)).toBe(true);
        const audioOnly = await source.read({ start_seconds: 0, end_seconds: 0.25, modalities: ["audio"] });
        expect(audioOnly).toMatchObject({ audio: { start_seconds: 0 } });
        expect(audioOnly).not.toHaveProperty("frames");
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
  60_000,
);
