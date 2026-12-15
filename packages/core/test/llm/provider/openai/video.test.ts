// @summary Stateless client-side video reads must replay reasoning, calls and media in order.
import { expect, test } from "bun:test";
import type { VideoSource } from "../../../../src/llm/provider/openai/video";
import { ProviderManager } from "../../../../src/llm/provider-manager";

const model = { provider: "openai", modelId: "gpt-6.3-astra" } as const;
const metadata = { duration_seconds: 4, width: 320, height: 180, source_fps: 30, has_audio: false };
const call = {
  type: "video_read_call",
  status: "completed",
  call_id: "read",
  video_id: "clip",
  start_seconds: 1,
  end_seconds: 3,
  modalities: ["frames"],
  frames: { fps: 2 },
  compression: 0.05,
};

function endpoint(outputs: unknown[][]) {
  const requests: { input: unknown[] }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/responses") return new Response(null, { status: 404 });
      requests.push(await request.json());
      return Response.json({
        status: "completed",
        output: outputs.shift(),
        usage: { input_tokens: 43, output_tokens: 7 },
      });
    },
  });
  const manager = new ProviderManager({ provider: { openai: { baseUrl: `${server.url}v1` } } });
  manager.setApiKey("openai", "local-test");
  return {
    manager,
    requests,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

test("only the supported API model can start an inspection, and revoking the key takes effect before sending", async () => {
  using api = endpoint([]);
  expect(api.manager.createVideoInspection({ ...model, provider: "chatgpt" })).toBeUndefined();
  expect(api.manager.createVideoInspection({ ...model, modelId: "gpt-6.2-astra" })).toBeUndefined();
  const inspect = api.manager.createVideoInspection(model)!;
  api.manager.removeApiKey("openai");
  await expect(
    inspect("What changes?", { metadata, read: async () => "No media" }, AbortSignal.timeout(5000)),
  ).rejects.toThrow(/key/i);
  expect(api.requests).toEqual([]);
});

test("replays encrypted reasoning and compression with ordered client outputs, returning only the final answer and usage", async () => {
  const reasoning = { type: "reasoning", encrypted_content: "opaque", summary: [] };
  const meta = { type: "video_metadata_call", execution: "client", video_id: "clip", call_id: "meta" };
  const media = { frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,/9j/" }] };
  using api = endpoint([
    [reasoning, meta, call],
    [{ type: "message", content: [{ type: "output_text", text: "Blue at 1s" }] }],
  ]);
  const result = await api.manager.createVideoInspection(model)!(
    "What changes?",
    {
      metadata,
      read: async (request) => {
        expect(request).toMatchObject({ start_seconds: 1, end_seconds: 3, frames: { fps: 2 } });
        return media;
      },
    },
    AbortSignal.timeout(5000),
  );
  expect(api.requests[0]).toMatchObject({
    model: model.modelId,
    store: false,
    tools: [{ type: "video_read", execution: "client" }],
    include: ["reasoning.encrypted_content"],
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "What changes?" },
          { type: "input_video_reference", execution: "client", video_id: "clip" },
        ],
      },
    ],
  });
  expect(api.requests[1]!.input).toEqual([
    ...api.requests[0]!.input,
    reasoning,
    meta,
    { ...call, execution: "client" },
    { type: "video_metadata_call_output", execution: "client", call_id: "meta", output: metadata },
    { type: "video_read_call_output", execution: "client", status: "completed", call_id: "read", output: media },
  ]);
  expect(result).toEqual({ text: "Blue at 1s", inputTokens: 86, outputTokens: 14, reads: 1 });
});

test.each([{ video_id: "other" }, { file_id: "file-1" }, { execution: "server" }, { status: "incomplete" }])(
  "rejects unbound or incomplete requests before decoding: %j",
  async (invalid) => {
    using api = endpoint([[{ ...call, ...invalid }]]);
    let decoded = false;
    const source: VideoSource = {
      metadata,
      async read() {
        decoded = true;
        return "unavailable";
      },
    };
    await expect(api.manager.createVideoInspection(model)!("Watch", source, AbortSignal.timeout(5000))).rejects.toThrow(
      /video call/i,
    );
    expect(decoded).toBe(false);
    expect(api.requests).toHaveLength(1);
  },
);

test("bounds repeated billable requests, including metadata-only loops", async () => {
  using api = endpoint(
    Array.from({ length: 20 }, (_, i) => [
      { type: "video_metadata_call", execution: "client", video_id: "clip", call_id: `m${i}` },
    ]),
  );
  await expect(
    api.manager.createVideoInspection(model)!(
      "Watch",
      { metadata, read: async () => "unavailable" },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow(/limit/);
  expect(api.requests.length).toBeLessThan(20);
});
