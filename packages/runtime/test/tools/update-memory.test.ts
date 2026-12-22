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

  it("revises a full note by ID even when the default and exception share the same words", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const original = createUpdateMemoryTool(tmpDir, "original");
    const note = { action: "upsert", type: "feedback", name: "Review style" } as const;
    await original.execute(
      { ...note, id: "review", content: "Default: English.\nPublic reviews: English." },
      makeCtx(),
    );
    await original.execute({ ...note, id: "other", content: "Other reviews: English." }, makeCtx());
    const index = join(tmpDir, "MEMORY.md");
    const reference = "Manual reference: [review](review.md)\n";
    await writeFile(index, reference + (await readFile(index, "utf8")));

    const tool = createUpdateMemoryTool(tmpDir, "later");
    const result = await tool.execute(
      {
        action: "upsert",
        id: "review",
        type: "feedback",
        description: "Default: French.",
        content: "Default: French.\nPublic reviews: English.",
      },
      makeCtx(),
    );
    expect(result.metadata).toMatchObject({ action: "upsert", memoryId: "review", updated: true });
    const entries = await readMemory(tmpDir);
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.id === "review")).toMatchObject({
      name: "Review style",
      type: "feedback",
      sessionId: "original",
      content: "Default: French.\nPublic reviews: English.",
      description: "Default: French.",
    });
    expect(entries.find((entry) => entry.id === "other")?.content).toBe("Other reviews: English.");
    const updated = await readFile(index, "utf8");
    expect(updated).toContain(reference);
    expect(updated).toContain("- [Review style](review.md) — Default: French.");
    expect(updated).not.toContain("Default: English.");
  });

  it("preserves a custom index description until the caller provides a replacement", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-"));
    const tool = createUpdateMemoryTool(tmpDir);
    const note = { action: "upsert", id: "language", type: "feedback" } as const;
    await tool.execute({ ...note, content: "Use English", description: "Review language" }, makeCtx());
    await tool.execute({ ...note, content: "Use French" }, makeCtx());
    expect((await readMemory(tmpDir))[0].description).toBe("Review language");
    await tool.execute({ ...note, content: "Use French", description: "Internal reviews" }, makeCtx());
    expect((await readMemory(tmpDir))[0].description).toBe("Internal reviews");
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
