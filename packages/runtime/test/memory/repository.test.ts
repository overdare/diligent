// @summary Tests for shared memory mutations used by agent tools and client RPC
import { afterEach, describe, expect, it } from "bun:test";
import { lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@diligent/core/tool-contract";
import { deleteMemory, readMemory, upsertMemory } from "@diligent/runtime/memory";
import { createUpdateMemoryTool } from "@diligent/runtime/tools";

const ctx: ToolContext = { toolCallId: "repo-test", signal: new AbortController().signal, abort: () => {} };

function indexLines(index: string): string[] {
  return index.split("\n").filter((line) => line.startsWith("- ["));
}

describe("memory repository", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("persists every save when the agent writes several memories at once", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const tool = createUpdateMemoryTool(tmpDir, "session-1");

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        tool.execute({ action: "upsert", type: "project", content: `Remaining work ${i}` }, ctx),
      ),
    );

    expect(await readMemory(tmpDir)).toHaveLength(10);
    expect(indexLines(await readFile(join(tmpDir, "MEMORY.md"), "utf8"))).toHaveLength(10);
  });

  it("creates a memory file and an index line from the name and description", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));

    const { entry, status } = await upsertMemory(tmpDir, {
      type: "reference",
      name: "Combat design doc",
      description: "Full combat design lives in docs/design/combat.md",
      content: "See docs/design/combat.md for the combat design.",
      sessionId: "session-1",
    });

    expect(status).toBe("created");
    expect(entry).toMatchObject({ id: "combat-design-doc", name: "Combat design doc", sessionId: "session-1" });
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toBe(
      "# Memory Index\n\n- [Combat design doc](combat-design-doc.md) — Full combat design lives in docs/design/combat.md\n",
    );
  });

  it("gives memories with the same title distinct files", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));

    const first = await upsertMemory(tmpDir, { type: "project", name: "Plan", content: "First plan" });
    const second = await upsertMemory(tmpDir, { type: "project", name: "plan", content: "Second plan" });

    expect([first.entry.id, second.entry.id]).toEqual(["plan", "plan-2"]);
    expect((await readdir(tmpDir)).sort()).toEqual(["MEMORY.md", "plan-2.md", "plan.md"]);
  });

  it("derives the description from content when none is given", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));

    const { entry } = await upsertMemory(tmpDir, {
      type: "project",
      content: "## Remaining work\n- connect the HP bar to the damage event",
    });

    expect(entry.description).toBe("Remaining work");
  });

  it.each(["Personal notes", "---\nmetadata: [\n---\nKeep me", "---\ntype: unknown\n---\nKeep me"])(
    "refuses to overwrite or delete an unrecognized file: %s",
    async (text) => {
      tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
      const path = join(tmpDir, "manual.md");
      const index = "# Notes\n- [Author](manual.md) — handwritten\n";
      await writeFile(path, text);
      await writeFile(join(tmpDir, "MEMORY.md"), index);
      await expect(upsertMemory(tmpDir, { id: "manual", type: "feedback", content: "Changed" })).rejects.toThrow(
        "manual",
      );
      await expect(deleteMemory(tmpDir, "manual")).rejects.toThrow("manual");
      expect(await readFile(path, "utf8")).toBe(text);
      expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toBe(index);
    },
  );

  it.skipIf(process.platform === "win32")("never follows or replaces a linked memory file", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    await upsertMemory(tmpDir, { id: "original", type: "project", content: "Original note" });
    const link = join(tmpDir, "alias.md");
    await symlink("original.md", link);
    expect((await readMemory(tmpDir)).map((entry) => entry.id)).toEqual(["original"]);
    await expect(upsertMemory(tmpDir, { id: "alias", type: "project", content: "Other" })).rejects.toThrow("alias");
    await expect(deleteMemory(tmpDir, "alias")).rejects.toThrow("alias");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("does not mutate notes through a symlinked index", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const target = join(tmpDir, "notes.txt");
    await writeFile(target, "Personal notes");
    await symlink(target, join(tmpDir, "MEMORY.md"));
    await expect(upsertMemory(tmpDir, { id: "one", type: "project", content: "New note" })).rejects.toThrow(
      "MEMORY.md",
    );
    expect(await readFile(target, "utf8")).toBe("Personal notes");
    expect((await readdir(tmpDir)).sort()).toEqual(["MEMORY.md", "notes.txt"]);
  });

  it("respects a manual edit to a previously generated description", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const path = join(tmpDir, "review.md");
    await upsertMemory(tmpDir, { id: "review", type: "feedback", content: "English" });
    const first = await readFile(path, "utf8");
    await writeFile(path, first.replace("description: English", "description: Review language"));
    const saved = await upsertMemory(tmpDir, { id: "review", type: "feedback", content: "French" });
    expect(saved.entry.description).toBe("Review language");
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toContain("Review language");
  });

  it("keeps an explicitly supplied description even when it matched the original first line", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const note = { id: "style", type: "feedback" } as const;
    await upsertMemory(tmpDir, { ...note, description: "Review style", content: "Review style\nShort." });
    const result = await upsertMemory(tmpDir, { ...note, content: "Explain only the decisions." });
    expect(result.entry.description).toBe("Review style");
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toContain("— Review style");
  });

  it("does not let multiline titles introduce other index entries", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    await upsertMemory(tmpDir, { id: "one", name: "One\r\nTitle", type: "reference", content: "Source" });
    expect((await readMemory(tmpDir))[0].name).toBe("One Title");
    await deleteMemory(tmpDir, "one");
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).not.toContain("one.md");
  });

  it("revises a memory by id in place instead of adding another index line", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const { entry } = await upsertMemory(tmpDir, {
      id: "combat",
      type: "project",
      content: "Remaining: HP bar",
    });
    await upsertMemory(tmpDir, { id: "other", type: "project", content: "Other memory" });

    const revised = await upsertMemory(tmpDir, {
      id: entry.id,
      type: "project",
      content: "Remaining: floating damage numbers",
    });

    expect(revised.status).toBe("updated");
    expect(revised.entry.description).toBe("Remaining: floating damage numbers");
    expect(indexLines(await readFile(join(tmpDir, "MEMORY.md"), "utf8"))).toEqual([
      "- [combat](combat.md) — Remaining: floating damage numbers",
      "- [other](other.md) — Other memory",
    ]);
  });

  it("refreshes an existing memory instead of saving the same content twice", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const first = await upsertMemory(tmpDir, { type: "feedback", content: "Prefer  Korean responses" });

    const again = await upsertMemory(tmpDir, { type: "feedback", content: "prefer korean responses " });

    expect(again.status).toBe("duplicate");
    expect(again.entry.id).toBe(first.entry.id);
    expect(await readMemory(tmpDir)).toHaveLength(1);
  });

  it("reports duplicates through the agent tool", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const tool = createUpdateMemoryTool(tmpDir);
    await tool.execute({ action: "upsert", type: "feedback", content: "Use Bun" }, ctx);

    const result = await tool.execute({ action: "upsert", type: "feedback", content: "Use Bun" }, ctx);

    expect(result.output).toContain("Memory already saved");
    expect(result.metadata).toMatchObject({ status: "duplicate", updated: true });
  });

  it("rejects ids that are not plain file names", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));

    for (const id of ["../escape", "nested/file", "MEMORY", ".hidden"]) {
      await expect(upsertMemory(tmpDir, { id, type: "project", content: "x" })).rejects.toThrow("Invalid memory id");
    }
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it("deletes the memory file and its index line", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    const { entry } = await upsertMemory(tmpDir, { type: "feedback", content: "Use Bun" });
    await upsertMemory(tmpDir, { id: "kept", type: "project", content: "Kept" });

    expect(await deleteMemory(tmpDir, "missing")).toBe(false);
    expect(await deleteMemory(tmpDir, entry.id)).toBe(true);
    expect((await readMemory(tmpDir)).map((memory) => memory.id)).toEqual(["kept"]);
    expect(indexLines(await readFile(join(tmpDir, "MEMORY.md"), "utf8"))).toEqual(["- [kept](kept.md) — Kept"]);
  });

  it("removes a dangling index line even when its file is already gone", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-repo-"));
    await writeFile(join(tmpDir, "MEMORY.md"), "# Memory Index\n\n- [Gone](gone.md) — removed by hand\n");

    expect(await deleteMemory(tmpDir, "gone")).toBe(true);
    expect(await readFile(join(tmpDir, "MEMORY.md"), "utf8")).toBe("# Memory Index\n\n");
  });
});
