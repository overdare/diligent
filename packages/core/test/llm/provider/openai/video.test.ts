// @summary Verify original uploads and native video input in the normal streamed agent request.
import { expect, test } from "bun:test";
import { createOpenAIStream } from "../../../../src/llm/provider/openai";
import { bindVideoInput } from "../../../../src/llm/provider/openai/video";
import { createStreamTurnScope } from "../../../../src/llm/turn-scope";
import type { UserMessage } from "../../../../src/types";
import { TEST_MODEL } from "../../../helpers/chatgpt-stream";

const model = { ...TEST_MODEL, provider: "openai" as const, modelId: "gpt-6.3-astra" };
const bytes = Uint8Array.of(0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 255, 9);
function endpoint(
  options: { uploadError?: boolean; analysisError?: boolean; deleteError?: boolean; cancel?: AbortController } = {},
) {
  const requests: string[] = [];
  let upload: FormData | undefined;
  const bodies: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (request.headers.get("authorization") !== "Bearer local-test") return new Response(null, { status: 401 });
      const failure = () => Response.json({ error: { message: "private provider details" } }, { status: 500 });
      switch (path) {
        case "/v1/files":
          upload = await request.formData();
          return options.uploadError ? failure() : Response.json({ id: "file-clip" });
        case "/v1/responses": {
          bodies.push(await request.json());
          options.cancel?.abort();
          if (options.analysisError) return failure();
          const events = [
            {
              type: "response.output_item.done",
              item: { type: "video_read_call", execution: "server", status: "completed", call_id: "read" },
            },
            { type: "response.output_text.delta", delta: "Blue at 1s" },
            {
              type: "response.completed",
              response: { status: "completed", usage: { input_tokens: 43, output_tokens: 7 } },
            },
          ];
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        case "/v1/files/file-clip":
          return options.deleteError ? failure() : Response.json({ id: "file-clip", deleted: true });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const stream = createOpenAIStream("local-test", `${server.url}v1`);
  const message: UserMessage = { role: "user", content: "When?", timestamp: 1 };
  const warnings: string[] = [];
  const turnScope = createStreamTurnScope({ onWarning: (warning) => warnings.push(warning) });
  let approvals = 0;
  bindVideoInput(message, () => async (destination, upload) => {
    approvals++;
    expect(destination).toBe(server.url.origin);
    await upload({
      extension: ".mp4",
      mediaType: "video/mp4",
      size: bytes.length,
      data: (async function* () {
        yield bytes.subarray(0, 5);
        yield bytes.subarray(5);
      })(),
    });
  });
  const run = async (scope = turnScope, selected = model, compacted = false) => {
    const response = stream(
      selected,
      {
        systemPrompt: [],
        tools: [],
        messages: [...(compacted ? [] : [message]), { role: "user", content: "Injected context", timestamp: 2 }],
        compactionSummary: compacted ? { type: "compaction", encrypted_content: "checkpoint" } : undefined,
      },
      { turnScope: scope, signal: options.cancel?.signal },
    );
    // Abort can reject the result while the HTTP request is still shutting down.
    try {
      return await response.result();
    } finally {
      await response.waitForInnerWork();
    }
  };
  return {
    requests,
    bodies,
    warnings,
    turnScope,
    run,
    get upload() {
      return upload!;
    },
    get approvals() {
      return approvals;
    },
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

const uploadPath = "POST /v1/files";
const responsePath = "POST /v1/responses";
const deletePath = "DELETE /v1/files/file-clip";

test("the active turn streams its answer and usage with a server reference on the original user message", async () => {
  using api = endpoint();
  const { message } = await api.run();
  expect(message.content).toEqual([{ type: "text", text: "Blue at 1s" }]);
  expect(message.usage).toMatchObject({ inputTokens: 43, outputTokens: 7 });
  expect(api.upload.get("purpose")).toBe("user_data");
  expect(api.upload.get("expires_after[anchor]")).toBe("created_at");
  expect(api.upload.get("expires_after[seconds]")).toBe("3600");
  const file = api.upload.get("file") as File;
  expect(file.name).toBe("clip.mp4");
  expect(file.type).toBe("video/mp4");
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  await api.run();
  for (const body of api.bodies)
    expect(body).toMatchObject({
      store: false,
      stream: true,
      tools: [{ type: "video_read", execution: "server" }],
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "When?" },
            { type: "input_video_reference", execution: "server", file_id: "file-clip" },
          ],
        },
        { role: "user", content: [{ type: "input_text", text: "Injected context" }] },
      ],
    });
  expect(api.requests).toEqual([uploadPath, responsePath, responsePath]);
  await api.turnScope.dispose();
  expect(api.requests.at(-1)).toBe(deletePath);
  const next = createStreamTurnScope();
  await api.run(next);
  await next.dispose();
  expect(api.approvals).toBe(1);
  expect(JSON.stringify(api.bodies.at(-1))).not.toContain("video");
});

test("other models do not upload or receive a native video declaration", async () => {
  using api = endpoint();
  await api.run(api.turnScope, { ...model, modelId: "gpt-6.2-astra" });
  await api.turnScope.dispose();
  expect(api.approvals).toBe(0);
  expect(api.requests).toEqual([responsePath]);
  expect(JSON.stringify(api.bodies)).not.toContain("video");
});

test("upload failure does not send a prompt or echo upstream diagnostics", async () => {
  using api = endpoint({ uploadError: true });
  await expect(api.run()).rejects.toThrow(/Video upload failed/);
  await api.turnScope.dispose();
  expect(api.requests).toEqual([uploadPath]);
});

test.each(["failure", "cancellation"])("cleans up the upload after response %s", async (mode) => {
  using api = endpoint(mode === "failure" ? { analysisError: true } : { cancel: new AbortController() });
  await expect(api.run()).rejects.toThrow();
  await api.turnScope.dispose();
  expect(api.requests).toEqual([uploadPath, responsePath, deletePath]);
});

test("compaction reattaches the active reference without uploading again or replaying old text", async () => {
  using api = endpoint();
  await api.run();
  await api.run(api.turnScope, model, true);
  expect(api.requests).toEqual([uploadPath, responsePath, responsePath]);
  expect(api.bodies[1]).toMatchObject({
    input: [
      { type: "compaction", encrypted_content: "checkpoint" },
      { role: "user", content: [{ type: "input_video_reference", execution: "server", file_id: "file-clip" }] },
      { role: "user", content: [{ text: "Injected context" }] },
    ],
  });
  expect(api.approvals).toBe(1);
  await api.turnScope.dispose();
});

test("reports an unconfirmed deletion separately from the response", async () => {
  using api = endpoint({ deleteError: true });
  await api.run();
  await api.turnScope.dispose();
  expect(api.warnings).toEqual([expect.stringMatching(/deletion.*file-clip/)]);
});
