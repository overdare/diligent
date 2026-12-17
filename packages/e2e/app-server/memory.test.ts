// @summary App-server e2e tests for memory CRUD and filesystem persistence

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDiligentDir } from "@diligent/runtime";
import { readMemory } from "@diligent/runtime/memory";
import { createProtocolClient, type ProtocolTestClient } from "./helpers/protocol-client";
import { createTestServer } from "./helpers/server-factory";

let tmpDir = "";
let client: ProtocolTestClient;

afterEach(async () => {
  client?.close();
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  tmpDir = "";
});

// POSIX chmod alone does not prevent replacing a file in a writable directory.
const canBlockReplacement = process.platform === "win32" || process.platform === "darwin";
async function blockReplacement(path: string, blocked: boolean): Promise<void> {
  if (process.platform === "win32") {
    await chmod(path, blocked ? 0o444 : 0o644);
  } else {
    const result = Bun.spawnSync(["chflags", blocked ? "uchg" : "nouchg", path]);
    expect(result.exitCode).toBe(0);
  }
}

describe("memory", () => {
  test.skipIf(process.platform !== "win32" && process.getuid?.() === 0)(
    "starts a thread with read-only legacy ignore rules and migrates them when writable",
    async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "diligent-e2e-ignore-"));
      const paths = await ensureDiligentDir(tmpDir);
      const path = join(paths.root, ".gitignore");
      const original = "custom/\nknowledge/\n";
      await writeFile(path, original);
      const server = createTestServer({ cwd: tmpDir });
      client = createProtocolClient(server);
      await chmod(path, 0o444);
      try {
        const threadId = await client.initAndStartThread(tmpDir);
        expect(await client.request("thread/read", { threadId })).toMatchObject({ cwd: tmpDir });
        expect(await readFile(path, "utf8")).toBe(original);
      } finally {
        await chmod(path, 0o644);
        await server.shutdown();
      }

      await ensureDiligentDir(tmpDir);
      expect(await readFile(path, "utf8")).toBe("custom/\nmemory/\n");
    },
  );

  test.skipIf(!canBlockReplacement)(
    "failed index replacement leaves creates, updates and deletes unapplied",
    async () => {
      tmpDir = await mkdtemp(join(tmpdir(), "memory-index-blocked-"));
      const { memory } = await ensureDiligentDir(tmpDir);
      const server = createTestServer({ cwd: tmpDir });
      client = createProtocolClient(server);
      const threadId = await client.initAndStartThread(tmpDir);
      const save = (id: string, content: string) =>
        client.request("memory/update", { threadId, action: "upsert", id, type: "project", content });
      await save("kept", "Original");
      const index = join(memory, "MEMORY.md");
      const note = join(memory, "kept.md");
      const original = await readFile(note, "utf8");
      const lines = await readFile(index, "utf8");
      await blockReplacement(index, true);
      try {
        await expect(save("new", "New")).rejects.toThrow();
        await expect(save("kept", "Changed")).rejects.toThrow();
        expect(await readFile(note, "utf8")).toBe(original);
        await expect(client.request("memory/update", { threadId, action: "delete", id: "kept" })).rejects.toThrow();
        expect(await readFile(note, "utf8")).toBe(original);
        expect(await readFile(index, "utf8")).toBe(lines);
        expect((await readdir(memory)).sort()).toEqual(["MEMORY.md", "kept.md"]);
      } finally {
        await blockReplacement(index, false);
        await server.shutdown();
      }

      const reopened = createTestServer({ cwd: tmpDir });
      client.close();
      client = createProtocolClient(reopened);
      try {
        const next = await client.initAndStartThread(tmpDir);
        expect(await client.request("memory/list", { threadId: next })).toMatchObject({
          data: [{ id: "kept", content: "Original" }],
        });
      } finally {
        await reopened.shutdown();
      }
    },
  );

  test.skipIf(!canBlockReplacement)("repeated reads cannot duplicate a blocked legacy conversion", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-conversion-blocked-"));
    const { memory } = await ensureDiligentDir(tmpDir);
    const index = join(memory, "MEMORY.md");
    const source = join(memory, "memory.jsonl");
    const legacy = [
      { id: "stable", type: "pattern", content: "Stable note" },
      { id: "11111111-2222-3333-4444-555555555555", type: "pattern", content: "Generated note" },
    ]
      .map((entry) => JSON.stringify({ ...entry, timestamp: "2026-01-01T00:00:00Z" }))
      .join("\n");
    await writeFile(index, "# Custom index\n");
    await writeFile(source, legacy);
    const server = createTestServer({ cwd: tmpDir });
    client = createProtocolClient(server);
    await blockReplacement(index, true);
    try {
      const threadId = await client.initAndStartThread(tmpDir);
      for (let i = 0; i < 3; i++) {
        expect(await client.request("memory/list", { threadId })).toEqual({ data: [] });
      }
      expect((await readdir(memory)).sort()).toEqual(["MEMORY.md", "memory.jsonl"]);
      expect(await readFile(source, "utf8")).toBe(legacy);
    } finally {
      await blockReplacement(index, false);
      await server.shutdown();
    }

    await ensureDiligentDir(tmpDir);
    await ensureDiligentDir(tmpDir);
    expect((await readMemory(memory)).map((entry) => entry.id).sort()).toEqual(["generated-note", "stable"]);
    expect(await readFile(index, "utf8")).toBe(
      "# Custom index\n- [stable](stable.md) — Stable note\n- [generated-note](generated-note.md) — Generated note\n",
    );
    expect(await readFile(join(memory, ".memory.jsonl.migrated"), "utf8")).toBe(legacy);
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
