// @summary A pasted video is an approved native part of the user's own turn, not a second agent request.
import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DILIGENT_SERVER_REQUEST_METHODS } from "@diligent/protocol";
import { ProviderManager, resolveModel } from "@diligent/runtime";
import { createProtocolClient, type ProtocolTestClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

const fixture = join(import.meta.dir, "../fixtures/color-change.mp4");
type ResponseBody = { input: Array<{ type: string; role?: string; content?: unknown }> };

async function withVideo(
  testCase: (context: {
    client: ProtocolTestClient;
    threadId: string;
    path: string;
    origin: string;
    questions: string[];
    calls: string[];
    bodies: ResponseBody[];
    uploads: Uint8Array[];
  }) => Promise<void>,
  confirm = true,
  failDeletion = false,
) {
  const cwd = await mkdtemp(join(tmpdir(), "astra-input-"));
  const path = join(cwd, "reference clip.MP4");
  const questions: string[] = [];
  const calls: string[] = [];
  const bodies: ResponseBody[] = [];
  const uploads: Uint8Array[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const route = new URL(request.url).pathname;
      calls.push(`${request.method} ${route}`);
      if (route === "/v1/files") {
        const file = (await request.formData()).get("file") as File;
        uploads.push(new Uint8Array(await file.arrayBuffer()));
        return Response.json({ id: "file-test" });
      }
      if (route === "/v1/files/file-test") return Response.json({ id: "file-test", deleted: !failDeletion });
      bodies.push((await request.json()) as ResponseBody);
      const events = [
        { type: "response.output_text.delta", delta: "Scene changed." },
        {
          type: "response.completed",
          response: { status: "completed", usage: { input_tokens: 99, output_tokens: 4 } },
        },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const providerManager = new ProviderManager({ provider: { openai: { baseUrl: `${api.url}v1` } } });
  providerManager.setApiKey("openai", "local-test");
  const server = createTestServer({
    cwd,
    runtimeToolsConfig: {},
    streamFunction: providerManager.createProxyStream(),
    runtimeConfigOverrides: { providerManager, model: resolveModel({ provider: "openai", modelId: "gpt-6.3-astra" }) },
  });
  const client = createProtocolClient(server);
  try {
    await copyFile(fixture, path);
    client.onServerRequest(async (request) => {
      if (request.method === DILIGENT_SERVER_REQUEST_METHODS.USER_INPUT_REQUEST) {
        const question = request.params.request.questions[0]!;
        questions.push(question.question);
        const answers: Record<string, string> = {};
        if (confirm) answers[question.id] = question.options.find((o) => o.label === "Upload once")!.value!;
        return { method: request.method, result: { answers } };
      }
      return { method: request.method, result: { decision: "once" } };
    });
    const threadId = await client.initAndStartThread(cwd);
    await testCase({ client, threadId, path, origin: api.url.origin, questions, calls, bodies, uploads });
  } finally {
    client.close();
    api.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}

test("Astra receives the original before the first streamed answer, and history never reuploads it", async () => {
  await withVideo(async ({ client, threadId, path, origin, questions, calls, bodies, uploads }) => {
    const message = `Review "${path}" and compare "${path}".`;
    const events = await client.sendTurnAndWait(threadId, message);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(origin);
    expect(questions[0]).toContain("reference clip.MP4");
    expect(calls).toEqual(["POST /v1/files", "POST /v1/responses", "DELETE /v1/files/file-test"]);
    expect(uploads[0]).toEqual(new Uint8Array(await readFile(path)));
    expect(bodies[0]).toMatchObject({
      tools: expect.arrayContaining([{ type: "video_read", execution: "server" }]),
      input: expect.arrayContaining([
        {
          role: "user",
          type: "message",
          content: [
            { type: "input_text", text: message },
            { type: "input_video_reference", execution: "server", file_id: "file-test" },
          ],
        },
      ]),
    });
    expect(JSON.stringify(events)).toContain("Scene changed.");
    expect(JSON.stringify(events)).not.toContain("file-test");
    await client.sendTurnAndWait(threadId, "Explain your answer");
    expect(calls.slice(3)).toEqual(["POST /v1/responses"]);
    expect(JSON.stringify(bodies[1])).not.toContain("file-test");
    expect(questions).toHaveLength(1);
  });
});

test("declining an upload continues the original text turn without sending bytes", async () => {
  await withVideo(async ({ client, threadId, path, questions, calls, bodies }) => {
    const message = `Review "${path}"`;
    const events = await client.sendTurnAndWait(threadId, message);
    expect(questions).toHaveLength(1);
    expect(calls).toEqual(["POST /v1/responses"]);
    const { input } = bodies[0]!;
    expect(input.filter((item) => item.role === "user")).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: message }] },
    ]);
    expect(JSON.stringify(bodies)).not.toContain("video_read");
    expect(JSON.stringify(events)).toContain("Scene changed.");
  }, false);
});

test("file operations and incidental mentions do not request an upload", async () => {
  await withVideo(async ({ client, threadId, path, calls, questions }) => {
    for (const message of [
      `Delete "${path}"`,
      `Fix the code that generates \`${path}\``,
      `The output path is "${path}".`,
    ]) {
      await client.sendTurnAndWait(threadId, message);
    }
    expect(questions).toEqual([]);
    expect(calls).toEqual(Array(3).fill("POST /v1/responses"));
  });
});

test("an explicit video line selects only that attachment in a mixed request", async () => {
  await withVideo(async ({ client, threadId, path, questions, uploads }) => {
    const other = join(path, "..", "other.mp4");
    await copyFile(path, other);
    await client.sendTurnAndWait(threadId, `Compare with "${other}"\nvideo: "${path}"`);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("reference clip.MP4");
    expect(uploads).toHaveLength(1);
  });
});

test("a Korean request for a scene change still attaches the quoted video", async () => {
  await withVideo(async ({ client, threadId, path, uploads }) => {
    await client.sendTurnAndWait(threadId, `"${path}"\uc5d0\uc11c \ud654\uba74\uc774 \uc5b8\uc81c \ubc14\ub00c\uc5b4?`);
    expect(uploads).toHaveLength(1);
  });
});

test("mislabeled and oversized files stay text without stopping the turn", async () => {
  await withVideo(async ({ client, threadId, path, calls, questions, bodies }) => {
    await writeFile(path, "not a video despite its extension");
    await client.sendTurnAndWait(threadId, `Review "${path}"`);
    await copyFile(fixture, path);
    await truncate(path, 512 * 1024 * 1024 + 1);
    await client.sendTurnAndWait(threadId, `Review "${path}"`);
    expect(questions).toEqual([]);
    expect(calls).toEqual(["POST /v1/responses", "POST /v1/responses"]);
    expect(JSON.stringify(bodies)).not.toContain("input_video_reference");
  });
});

test("only the final edited steering text can attach a video", async () => {
  await withVideo(async ({ client, threadId, path, questions, calls, bodies }) => {
    for (const [id, content, edited] of [
      ["removed", `Review "${path}"`, "Explain instead."],
      ["added", "One more thing", `Watch "${path}"`],
    ] as const) {
      await client.request("turn/steer", { threadId, steerId: id, content });
      expect(await client.request("turn/steer/update", { threadId, steerId: id, content: edited })).toEqual({
        updated: true,
      });
    }
    await client.sendTurnAndWait(threadId, "Continue");
    expect(questions).toHaveLength(1);
    expect(calls).toEqual(["POST /v1/files", "POST /v1/responses", "DELETE /v1/files/file-test"]);
    const { input } = bodies[0]!;
    expect(input.filter((item) => item.role === "user")).toMatchObject([
      { content: [{ text: "Continue" }] },
      { content: [{ text: "Explain instead." }] },
      { content: [{ text: `Watch "${path}"` }, { type: "input_video_reference", file_id: "file-test" }] },
    ]);
  });
});

test("a cleanup warning does not replace the answer or prevent turn completion", async () => {
  await withVideo(
    async ({ client, threadId, path }) => {
      const events = await client.sendTurnAndWait(threadId, `When does the alert sound in "${path}"?`);
      expect(events.some((event) => event.method === "turn/completed")).toBe(true);
      expect(events.some((event) => event.method === "error")).toBe(false);
      expect(JSON.stringify(events)).toContain("Scene changed.");
      expect(events).toContainEqual(
        expect.objectContaining({
          method: "agent/event",
          params: expect.objectContaining({
            event: expect.objectContaining({
              type: "context_notice",
              presentation: expect.objectContaining({ content: expect.stringContaining("file-test") }),
            }),
          }),
        }),
      );
    },
    true,
    true,
  );
});
