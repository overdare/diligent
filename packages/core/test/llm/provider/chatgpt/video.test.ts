// @summary Subscription video is a turn-scoped hosted connector, not a platform API request.
import { afterEach, expect, test } from "bun:test";
import { Agent } from "../../../../src/agent/agent";
import { createChatGPTStream } from "../../../../src/llm/provider/chatgpt";
import { bindVideoInput } from "../../../../src/llm/provider/openai/video";
import type { UserMessage } from "../../../../src/types";
import { TEST_MODEL, testTokens } from "../../../helpers/chatgpt-stream";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const model = { ...TEST_MODEL, provider: "chatgpt" as const, modelId: "gpt-6.3-astra" };
const video = new Uint8Array([1, 2, 3, 4]);
const fileId = "file_test";
const uploadUrl = "https://uploads.example.test/blob?sig=private";
function harness(enabled = true, failUpload = false, compact = false) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let approved = 0;
  let blob: Uint8Array | undefined;
  let blobHeaders: Headers | undefined;
  const views: unknown[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    if (request.url === uploadUrl) {
      blobHeaders = request.headers;
      blob = new Uint8Array(await request.arrayBuffer());
      if (failUpload) return new Response("private upload details", { status: 403 });
      return new Response(null, { status: 201 });
    }
    if (request.headers.get("authorization") !== "Bearer token") return Response.json({}, { status: 401 });
    if (path === "/backend-api/ps/plugins/installed")
      return Response.json({
        plugins: [{ name: "video-tool", connector_id: "connector_openai_video_tool", enabled }],
        pagination: { next_page_token: null },
      });
    if (path === "/backend-api/files") return Response.json({ file_id: fileId, upload_url: uploadUrl });
    if (path === `/backend-api/files/${fileId}/uploaded`)
      return Response.json({ status: "success", download_url: "https://example.test/private-download" });
    if (path === `/backend-api/files/${fileId}`) return Response.json({ success: false }, { status: 404 });
    if (path === "/backend-api/ps/mcp") {
      const { method, id, params } = await request.json();
      if (method === "notifications/initialized") return new Response(null, { status: 204 });
      if (method === "initialize")
        return Response.json(
          { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } },
          { headers: { "mcp-session-id": "session" } },
        );
      if (method !== "tools/call" || request.headers.get("mcp-session-id") !== "session")
        return new Response(null, { status: 400 });
      views.push(params);
      const result = {
        content: [
          { type: "text", text: '{"frame_count":1,"audio_status":"present"}' },
          { type: "text", text: "Frame at 0.5 seconds" },
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
          { type: "audio", mimeType: "audio/wav", data: "YXVkaW8=" },
        ],
      };
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (path !== "/backend-api/codex/responses") return new Response(null, { status: 404 });
    bodies.push(await request.json());
    const events: unknown[] = [];
    if (enabled && bodies.length <= 2) {
      const item = {
        type: "function_call",
        name: "video_view",
        id: `item${bodies.length}`,
        call_id: `call${bodies.length}`,
        arguments: JSON.stringify({
          video: bodies.length === 1 ? "video_1" : "video_9",
          start: 0,
          end: 1,
          fps: 2,
          resolution: 240,
          modalities: ["frames", "audio"],
        }),
      };
      events.push({ type: "response.output_item.added", item }, { type: "response.output_item.done", item });
    } else events.push({ type: "response.output_text.delta", delta: "Done." });
    events.push({
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: compact && bodies.length === 1 ? 120_000 : 10, output_tokens: 4 },
      },
    });
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;
  const agent = new Agent(model, [], [], {
    llmMsgStreamFn: createChatGPTStream(() => testTokens("account"), { useWebSocket: false }),
    llmCompactionFn: async () => ({
      status: "ok",
      compactionSummary: { type: "compaction", encrypted_content: "checkpoint" },
    }),
  });
  const message: UserMessage = { role: "user", content: "Review the video", timestamp: 1 };
  bindVideoInput(message, () => async (destination, upload) => {
    expect(destination).toBe("https://chatgpt.com");
    approved++;
    await upload({
      extension: ".mp4",
      size: video.length,
      mediaType: "video/mp4",
      data: (async function* () {
        yield video;
      })(),
    });
  });
  return {
    agent,
    message,
    calls,
    bodies,
    views,
    get approved() {
      return approved;
    },
    get blob() {
      return blob;
    },
    get blobHeaders() {
      return blobHeaders;
    },
  };
}

test("only the selected upload can be inspected; frames and audio stay in the active turn", async () => {
  const h = harness();
  const history = await h.agent.prompt(h.message);
  expect(h.blob).toEqual(video);
  expect(h.blobHeaders?.has("authorization")).toBe(false);
  expect(h.blobHeaders?.has("ChatGPT-Account-ID")).toBe(false);
  expect(h.approved).toBe(1);
  expect(h.views).toEqual([
    expect.objectContaining({
      name: "video_understanding.video_view",
      arguments: expect.objectContaining({
        source_ref: `sediment://${fileId}`,
        start: 0,
        end: 1,
        fps: 2,
        resolution: 240,
        modalities: ["frames", "audio"],
      }),
    }),
  ]);
  expect(h.bodies[0]?.input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "additional_tools",
        tools: expect.arrayContaining([expect.objectContaining({ name: "video_view" })]),
      }),
    ]),
  );
  const second = JSON.stringify(h.bodies[1]);
  expect(second).toContain("data:image/png;base64,aW1hZ2U=");
  expect(second).toContain("data:audio/wav;base64,YXVkaW8=");
  expect(second).not.toContain(fileId);
  expect(second).not.toContain("private");
  expect(JSON.stringify(history)).not.toContain("base64");
  expect(h.calls.at(-1)).toBe(`DELETE /backend-api/files/${fileId}`);
  await h.agent.prompt({ role: "user", content: "Explain", timestamp: 2 });
  expect(JSON.stringify(h.bodies.at(-1))).not.toContain("base64");
  expect(h.approved).toBe(1);
});

test("compaction between a video read and the next sample retains its label, frames and audio", async () => {
  const h = harness(true, false, true);
  h.agent.restore([{ role: "user", content: "a".repeat(240_000), timestamp: 0 }]);
  await h.agent.prompt(h.message);
  const next = JSON.stringify(h.bodies[1]);
  expect(next).toContain("checkpoint");
  expect(next).toContain("Attached video: video_1");
  expect(next).toContain("data:image/png;base64,aW1hZ2U=");
  expect(next).toContain("data:audio/wav;base64,YXVkaW8=");
  expect(h.approved).toBe(1);
  expect(h.calls.filter((call) => call === "PUT /blob")).toHaveLength(1);
});

test("no connector means no upload or video tool and no switch to API billing", async () => {
  const h = harness(false);
  await h.agent.prompt(h.message);
  expect(h.approved).toBe(0);
  expect(h.calls).toEqual(["GET /backend-api/ps/plugins/installed", "POST /backend-api/codex/responses"]);
  expect(JSON.stringify(h.bodies)).not.toContain("video_view");
});

test("failed blob transfer requests cleanup without sending the turn or disclosing a signed URL", async () => {
  const h = harness(true, true);
  const failure = await h.agent.prompt(h.message).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("upload failed");
  expect(String(failure)).not.toContain("private");
  expect(String(failure)).not.toContain("uploads.example.test");
  expect(h.calls).toEqual([
    "GET /backend-api/ps/plugins/installed",
    "POST /backend-api/files",
    "PUT /blob",
    `DELETE /backend-api/files/${fileId}`,
  ]);
  expect(h.bodies).toEqual([]);
});

test("ordinary Astra prompts do not query connectors", async () => {
  const h = harness(false);
  await h.agent.prompt({ role: "user", content: "Hello", timestamp: 1 });
  expect(h.calls).toEqual(["POST /backend-api/codex/responses"]);
});
