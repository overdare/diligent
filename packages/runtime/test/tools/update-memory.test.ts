// @summary Tests for update_memory tool upsert and delete operations
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@diligent/core/tool-contract";
import { readMemory } from "@diligent/runtime/memory";
import { createUpdateMemoryTool } from "@diligent/runtime/tools";

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    toolCallId: "test-tc-1",
    signal: new AbortController().signal,
    abort: () => {},
    ...overrides,
  };
}

describe("update_memory tool", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("creates a memory file with its session and an index line", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir, "session-123");

    const result = await tool.execute(
      {
        action: "upsert",
        type: "project",
        name: "Combat damage",
        description: "Damage is server-authoritative",
        content: "Decision: hitscan on the server.\nWhy: client hits allowed speed hacks.",
      },
      makeCtx(),
    );

    expect(result.output).toBe("Memory saved: combat-damage [project] Damage is server-authoritative");
    expect(result.render?.outputSummary).toBe("1 memory entry saved");
    expect(result.metadata).toMatchObject({ memoryId: "combat-damage", updated: false });
    expect(await readMemory(tmpDir)).toMatchObject([
      {
        id: "combat-damage",
        type: "project",
        content: "Decision: hitscan on the server.\nWhy: client hits allowed speed hacks.",
        sessionId: "session-123",
      },
    ]);
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toContain(
      "- [Combat damage](combat-damage.md) — Damage is server-authoritative",
    );
  });

  it("updates an existing memory when its id is provided", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute({ action: "upsert", id: "current-plan", type: "project", content: "Add HP UI" }, makeCtx());

    const updateResult = await tool.execute(
      { action: "upsert", id: "current-plan", type: "project", content: "Add floating damage numbers" },
      makeCtx(),
    );

    expect(updateResult.output).toContain("Memory updated");
    expect(updateResult.render?.outputSummary).toBe("1 memory entry updated");
    expect(await readMemory(tmpDir)).toMatchObject([{ id: "current-plan", content: "Add floating damage numbers" }]);
  });

  it("patches one rule literally without losing exceptions, provenance or unrelated index notes", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const original = createUpdateMemoryTool(tmpDir, "original");
    await original.execute(
      {
        action: "upsert",
        id: "review",
        type: "feedback",
        name: "Review style",
        content: "Write in English.\nFor public releases, follow the editor's guidelines.",
      },
      makeCtx(),
    );
    const index = join(tmpDir, "MEMORY.md");
    const reference = "Manual reference: [review](review.md)\n";
    await writeFile(index, reference + (await readFile(index, "utf8")));
    const tool = createUpdateMemoryTool(tmpDir, "later");
    const result = await tool.execute(
      tool.parameters.parse({
        action: "patch",
        id: "review",
        old_text: "English",
        content: "French ($&)",
      }),
      makeCtx(),
    );
    expect(result.metadata).toMatchObject({ action: "patch", memoryId: "review", updated: true });
    expect(result.render?.inputSummary).toContain("patch review");
    expect(await readMemory(tmpDir)).toMatchObject([
      {
        id: "review",
        name: "Review style",
        type: "feedback",
        sessionId: "original",
        content: "Write in French ($&).\nFor public releases, follow the editor's guidelines.",
        description: "Write in French ($&).",
      },
    ]);
    const updated = await readFile(index, "utf8");
    expect(updated).toContain(reference);
    expect(updated).toContain("- [Review style](review.md) — Write in French ($&).");
    expect(updated).not.toContain("English");
  });

  it("updates a changed term in a custom summary without dropping its scope", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute(
      {
        action: "upsert",
        id: "language",
        type: "feedback",
        description: "Internal reviews: English",
        content: "Use English. Public reviews follow the editor.",
      },
      makeCtx(),
    );
    await tool.execute({ action: "patch", id: "language", old_text: "English", content: "French" }, makeCtx());
    expect((await readMemory(tmpDir))[0].description).toBe("Internal reviews: French");
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toContain("Internal reviews: French");
  });

  it("keeps independent edits to the same note and its custom summary", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute(
      {
        action: "upsert",
        id: "checks",
        type: "project",
        description: "Release checklist",
        content: "Build: slow\nTests: local",
      },
      makeCtx(),
    );
    await Promise.all([
      tool.execute({ action: "patch", id: "checks", old_text: "slow", content: "fast" }, makeCtx()),
      tool.execute({ action: "patch", id: "checks", old_text: "local", content: "CI" }, makeCtx()),
    ]);
    expect(await readMemory(tmpDir)).toMatchObject([
      { content: "Build: fast\nTests: CI", description: "Release checklist" },
    ]);
  });

  it("rejects missing, stale, overlapping and unchanged patches without writing", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute({ action: "upsert", id: "scope", type: "feedback", content: "aaa rules" }, makeCtx());
    const before = await readMemory(tmpDir);
    const index = await readFile(join(tmpDir, "MEMORY.md"), "utf8");
    const patch = { action: "patch", id: "scope", old_text: "rules", content: "steps" } as const;
    for (const fields of [
      { id: "gone" },
      { id: "../escape" },
      { old_text: "obsolete" },
      { old_text: "aa" },
      { content: "rules" },
    ]) {
      await expect(tool.execute({ ...patch, ...fields }, makeCtx())).rejects.toThrow();
    }
    for (const fields of [{ id: "" }, { old_text: " " }, { content: "" }, { action: "upsert", type: "project" }]) {
      expect(tool.parameters.safeParse({ ...patch, ...fields }).success).toBe(false);
    }
    expect(await readMemory(tmpDir)).toEqual(before);
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toBe(index);
  });

  it("deletes an existing memory", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute({ action: "upsert", id: "concise", type: "feedback", content: "Prefer concise" }, makeCtx());

    const deleteResult = await tool.execute({ action: "delete", id: "concise" }, makeCtx());
    const missingResult = await tool.execute({ action: "delete", id: "concise" }, makeCtx());

    expect(deleteResult.output).toBe("Memory deleted: concise");
    expect(deleteResult.render?.outputSummary).toBe("1 memory entry deleted");
    expect(missingResult.output).toBe("Memory not found: concise");
    expect(await readMemory(tmpDir)).toEqual([]);
  });
});
