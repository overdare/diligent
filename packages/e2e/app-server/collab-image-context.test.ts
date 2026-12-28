// @summary App-server e2e coverage for forwarding the parent's latest user message and image to a spawned child
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessage } from "@diligent/protocol";
import type { StreamFunction } from "@diligent/runtime";
import { createSimpleStream, createToolUseStream } from "./helpers/fake-stream";
import { createProtocolClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("spawn_agent child receives the parent's latest text and local image", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diligent-collab-image-context-"));
  const imagePath = ".diligent/images/ref.png";
  await mkdir(join(cwd, ".diligent", "images"), { recursive: true });
  await writeFile(join(cwd, imagePath), ONE_PIXEL_PNG);

  const childStream = createSimpleStream("child done");
  let rootId = "";
  let childUser: UserMessage | undefined;
  let imageLoaded: Promise<number | null> | undefined;

  const streamFunction: StreamFunction = (model, context, options) => {
    if (options.sessionId === rootId) {
      const last = context.messages.at(-1);
      if (last?.role === "tool_result" && last.toolName === "spawn_agent") {
        const spawned = JSON.parse(last.output) as { thread_id: string };
        return createToolUseStream(
          [{ id: "wait-child", name: "wait", input: { ids: [spawned.thread_id], timeout_ms: 60_000 } }],
          "parent done",
        )(model, context, options);
      }
      if (last?.role === "tool_result" && last.toolName === "wait") {
        return createSimpleStream("parent done")(model, context, options);
      }
      return createToolUseStream(
        [
          {
            id: "spawn-child",
            name: "spawn_agent",
            input: { message: "Child brief from parent", description: "child", agent_type: "general" },
          },
        ],
        "parent done",
      )(model, context, options);
    }

    const userMessage = context.messages.findLast((message) => message.role === "user");
    if (userMessage?.role === "user") {
      childUser = userMessage;
      const blocks = Array.isArray(userMessage.content) ? userMessage.content : [];
      const image = blocks.find((block) => block.type === "local_image");
      if (image && context.localImageLoader) {
        imageLoaded = context.localImageLoader.load(image).then((bytes) => bytes?.byteLength ?? null);
      }
    }
    return childStream(model, context, options);
  };

  const server = createTestServer({
    cwd,
    streamFunction,
    runtimeToolsConfig: { codeMode: "off" },
  });
  const client = createProtocolClient(server);
  try {
    rootId = await client.initAndStartThread(cwd);
    await client.request("thread/subscribe", { threadId: rootId });
    await client.request("turn/start", {
      threadId: rootId,
      message: "Please inspect this reference image and ask a child to help",
      attachments: [{ type: "local_image", path: imagePath, mediaType: "image/png", fileName: "ref.png" }],
    });
    await client.waitFor(
      (notification) =>
        notification.method === "turn/completed" && (notification.params as { threadId?: string }).threadId === rootId,
      10_000,
    );
    expect(childUser).toBeDefined();
    const content = childUser?.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) throw new Error("Expected forwarded child content blocks");
    expect(content).toEqual([
      {
        type: "text",
        text: "Forwarded from the parent session's latest user message (reference context only; the parent brief below defines your task):",
      },
      { type: "text", text: "Please inspect this reference image and ask a child to help" },
      { type: "local_image", path: imagePath, mediaType: "image/png", fileName: "ref.png" },
      { type: "text", text: "Parent spawn brief (defines your task):\n\nChild brief from parent" },
    ]);
    expect(content.some((block) => block.type === "image")).toBe(false);
    expect(await imageLoaded).toBe(ONE_PIXEL_PNG.byteLength);
  } finally {
    client.close();
    await server.shutdown();
    await rm(cwd, { recursive: true, force: true });
  }
});
