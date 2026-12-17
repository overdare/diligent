// @summary App-server e2e tests for memory CRUD and filesystem persistence

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDiligentDir } from "@diligent/runtime";
import { readMemory } from "@diligent/runtime/memory";
import { createSimpleStream } from "./helpers/fake-stream";
import { createProtocolClient, type ProtocolTestClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

let tmpDir = "";
let client: ProtocolTestClient;

afterEach(async () => {
  client?.close();
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  tmpDir = "";
});

describe("memory", () => {
  test("a retained thread sees index edits and deletions on the next request", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-memory-"));
    const prompts: string[] = [];
    const stream = createSimpleStream("ok");
    const server = createTestServer({
      cwd: tmpDir,
      runtimeToolsConfig: { codeMode: "off" },
      streamFunction: (model, context, options) => {
        prompts.push(context.systemPrompt.find((section) => section.label === "memory")?.content ?? "");
        return stream(model, context, options);
      },
    });
    client = createProtocolClient(server);
    const threadId = await client.initAndStartThread(tmpDir);
    const note = { threadId, id: "language", type: "feedback", action: "upsert" } as const;
    await client.request("memory/update", { ...note, content: "Write in English" });
    await client.sendTurnAndWait(threadId, "first");
    await client.request("memory/update", {
      ...note,
      description: "Write in French",
      content: "Use French for reviews.",
    });
    await client.sendTurnAndWait(threadId, "second");
    await client.request("memory/update", { threadId, id: note.id, action: "delete" });
    await client.sendTurnAndWait(threadId, "third");
    expect(prompts[0]).toContain("Write in English");
    expect(prompts[1]).toContain("Write in French");
    expect(prompts[1]).not.toContain("Write in English");
    expect(prompts[2]).toBe("");
  });

  test("disabling agent memory hides the tools and notes but does not prevent user-managed deletion", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-memory-"));
    const inputs: string[] = [];
    const stream = createSimpleStream("ok");
    const server = createTestServer({
      cwd: tmpDir,
      runtimeToolsConfig: { codeMode: "off" },
      runtimeConfigOverrides: { diligent: { memory: { enabled: false }, tools: { codeMode: "off" } } },
      streamFunction: (model, context, options) => {
        inputs.push(JSON.stringify([context.systemPrompt, context.tools, context.messages]));
        return stream(model, context, options);
      },
    });
    client = createProtocolClient(server);
    const threadId = await client.initAndStartThread(tmpDir);
    await client.request("memory/update", {
      threadId,
      id: "hidden",
      action: "upsert",
      type: "feedback",
      content: "Private preference",
    });
    const catalog = (await client.request("tools/list", { threadId })) as { tools: Array<{ name: string }> };
    expect(catalog.tools.map((tool) => tool.name)).not.toContain("search_memory");
    expect(catalog.tools.map((tool) => tool.name)).not.toContain("update_memory");
    await client.sendTurnAndWait(threadId, "hello");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toMatch(/Private preference|search_memory|update_memory/);
    expect(await client.request("memory/update", { threadId, id: "hidden", action: "delete" })).toMatchObject({
      deleted: true,
    });
  });

  test("memory entries can be added, updated, listed, deleted, and persisted through JSON-RPC", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-memory-"));
    const server = createTestServer({ cwd: tmpDir });
    client = createProtocolClient(server);

    const threadId = await client.initAndStartThread(tmpDir);
    const added = (await client.request("memory/update", {
      action: "upsert",
      threadId,
      type: "feedback",
      name: "Focused tests",
      content: "Use focused tests before the full suite",
    })) as {
      entry: { id: string; name: string; description: string; type: string; content: string };
    };
    expect(added.entry).toMatchObject({
      id: "focused-tests",
      name: "Focused tests",
      description: "Use focused tests before the full suite",
      type: "feedback",
      content: "Use focused tests before the full suite",
    });

    const updated = (await client.request("memory/update", {
      action: "upsert",
      threadId,
      id: added.entry.id,
      type: "project",
      description: "Run focused tests first",
      content: "Run focused tests before the full suite",
    })) as {
      entry: { id: string; type: string; content: string };
    };
    expect(updated.entry).toMatchObject({
      id: added.entry.id,
      type: "project",
      content: "Run focused tests before the full suite",
    });

    const listed = (await client.request("memory/list", { threadId, limit: 10 })) as {
      data: Array<{ id: string; type: string }>;
    };
    expect(listed.data).toContainEqual(expect.objectContaining({ id: added.entry.id, type: "project" }));

    const paths = await ensureDiligentDir(tmpDir);
    expect(await readFile(join(paths.memory, "MEMORY.md"), "utf8")).toContain(
      "- [Focused tests](focused-tests.md) — Run focused tests first",
    );

    const deleted = (await client.request("memory/update", {
      action: "delete",
      threadId,
      id: added.entry.id,
    })) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);

    const persisted = await readMemory(paths.memory);
    expect(persisted.some((entry) => entry.id === added.entry.id)).toBe(false);
    expect(await readFile(join(paths.memory, "MEMORY.md"), "utf8")).not.toContain("focused-tests.md");
  });

  test("memory/list returns memory files written by another agent into the project memory directory", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-memory-"));
    const paths = await ensureDiligentDir(tmpDir);
    await writeFile(
      join(paths.memory, "combat-damage.md"),
      "---\nname: combat-damage\ndescription: Server-authoritative hitscan\nmetadata:\n  type: project\n---\n\nDamage is computed on the server.\n",
    );
    const server = createTestServer({ cwd: tmpDir });
    client = createProtocolClient(server);
    const threadId = await client.initAndStartThread(tmpDir);

    const listed = (await client.request("memory/list", { threadId })) as { data: unknown[] };

    expect(listed.data).toEqual([
      expect.objectContaining({
        id: "combat-damage",
        description: "Server-authoritative hitscan",
        type: "project",
        content: "Damage is computed on the server.",
      }),
    ]);
  });

  test("memory/update honors a caller-defined id and rejects ids that are not file names", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-memory-"));
    const server = createTestServer({ cwd: tmpDir });
    client = createProtocolClient(server);
    const threadId = await client.initAndStartThread(tmpDir);

    const created = (await client.request("memory/update", {
      action: "upsert",
      threadId,
      id: "project.runtime",
      type: "feedback",
      content: "Use Bun",
    })) as { entry: { id: string } };

    expect(created.entry.id).toBe("project.runtime");
    await expect(
      client.request("memory/update", { action: "upsert", threadId, id: "../outside", type: "project", content: "x" }),
    ).rejects.toThrow("Invalid memory id");
  });
});
