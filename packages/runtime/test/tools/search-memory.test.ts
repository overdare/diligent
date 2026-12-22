// @summary Tests for search_memory tool lookup by id and content
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@diligent/core/tool-contract";
import { upsertMemory } from "@diligent/runtime/memory";
import { createSearchMemoryTool, createUpdateMemoryTool } from "@diligent/runtime/tools";

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    toolCallId: "test-tc-search-1",
    signal: new AbortController().signal,
    abort: () => {},
    ...overrides,
  };
}

async function seed(dir: string, memories: Array<{ id: string; content: string; description?: string }>) {
  for (const memory of memories) await upsertMemory(dir, { type: "project", ...memory });
}

describe("search_memory tool", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("finds an entry by exact id", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const updateTool = createUpdateMemoryTool(tmpDir);
    const searchTool = createSearchMemoryTool(tmpDir);

    const saveResult = await updateTool.execute(
      { action: "upsert", type: "feedback", content: "Prefer concise responses" },
      makeCtx(),
    );
    const memoryId = saveResult.metadata?.memoryId;
    if (typeof memoryId !== "string") throw new Error("Expected memory id in metadata");

    const result = await searchTool.execute({ id: memoryId }, makeCtx());

    expect(result.output).toContain(memoryId);
    expect(result.output).toContain("Prefer concise responses");
    expect(result.render?.inputSummary).toContain(memoryId);
  });

  it("finds entries by keyword tokens case-insensitively", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "fork", content: "Implement thread fork feature" },
      { id: "reload", content: "Implement skill runtime reload feature" },
      { id: "panel", content: "Fork thread view into dedicated panel" },
    ]);

    const result = await createSearchMemoryTool(tmpDir).execute({ query: "THREAD fork" }, makeCtx());

    expect(result.output).toContain("Implement thread fork feature");
    expect(result.output).toContain("Fork thread view into dedicated panel");
    expect(result.output).not.toContain("Implement skill runtime reload feature");
    expect(result.metadata).toMatchObject({ matchCount: 2 });
  });

  it("matches the description as well as the content", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "publish", description: "Last world publish state", content: "Version 12 went live." },
      { id: "combat", content: "Server-authoritative hitscan." },
    ]);

    const result = await createSearchMemoryTool(tmpDir).execute({ query: "publish" }, makeCtx());

    expect(result.metadata?.ids).toEqual(["publish"]);
  });

  it("filters Korean queries instead of returning unrelated entries", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "language", content: "Prefer \uD55C\uAD6D\uC5B4 responses" },
      { id: "unrelated", content: "Prefer concise responses" },
    ]);

    const result = await createSearchMemoryTool(tmpDir).execute({ query: "\uD55C\uAD6D\uC5B4" }, makeCtx());

    expect(result.metadata?.ids).toEqual(["language"]);
    expect(result.output).not.toContain("unrelated");
  });

  it("does not treat a query without searchable characters as a wildcard", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [{ id: "unrelated", content: "Test memory" }]);

    const result = await createSearchMemoryTool(tmpDir).execute({ query: "!!!" }, makeCtx());

    expect(result.metadata?.ids).toEqual([]);
  });

  it("finds a term inside inflected and compound words", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      // Korean: "In the shop, a refund returns currency. The boss fight has 3 stages."
      {
        id: "shop",
        content:
          "\uC0C1\uC810\uC5D0\uC11C \uD658\uBD88\uC740 \uC7AC\uD654\uB97C \uB3CC\uB824\uC900\uB2E4. \uBCF4\uC2A4\uC804\uC740 3\uB2E8\uACC4\uB2E4.",
      },
      { id: "combat", content: "Enemies drop coins" },
    ]);
    const tool = createSearchMemoryTool(tmpDir);

    for (const query of ["\uC0C1\uC810", "\uD658\uBD88", "\uC7AC\uD654", "\uBCF4\uC2A4", "\uBCF4\uC2A4\uC804"]) {
      expect((await tool.execute({ query }, makeCtx())).metadata?.ids).toEqual(["shop"]);
    }
    expect((await tool.execute({ query: "COIN" }, makeCtx())).metadata?.ids).toEqual(["combat"]);
  });

  it("ranks whole words above partial ones and does not match a longer query to a shorter word", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "short-word", description: "cache", content: "Use a cache" },
      { id: "pr-style", content: "Review guidelines" },
    ]);
    // Saved last, so recency alone would put it first.
    await seed(tmpDir, [{ id: "project", content: "Build digital assets" }]);
    const tool = createSearchMemoryTool(tmpDir);

    expect((await tool.execute({ query: "PR" }, makeCtx())).metadata?.ids).toEqual(["pr-style", "project"]);
    expect((await tool.execute({ query: "project" }, makeCtx())).metadata?.ids).toEqual(["project"]);
    expect((await tool.execute({ query: "package" }, makeCtx())).metadata?.ids).toEqual([]);
  });

  it("centers a preview on a partial hit when no whole word matches", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [{ id: "loot", description: "Rules", content: `${"Intro. ".repeat(90)}Bosses drop 3 coins.` }]);
    const result = await createSearchMemoryTool(tmpDir).execute({ query: "coin" }, makeCtx());
    expect(result.output).toContain("Bosses drop 3 coins.");
  });

  it("finds entries by id prefix", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "decision.server-combat", content: "Server handles combat damage" },
      { id: "decision.mobile-controls", content: "Controls target mobile first" },
      { id: "current-plan", content: "Add HP UI" },
    ]);

    const result = await createSearchMemoryTool(tmpDir).execute({ id_prefix: "decision." }, makeCtx());

    expect(new Set(result.metadata?.ids as string[])).toEqual(
      new Set(["decision.mobile-controls", "decision.server-combat"]),
    );
    expect(result.output).not.toContain("current-plan");
  });

  it("ranks entries with more keyword matches first", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [
      { id: "both", content: "Thread fork feature for web client" },
      { id: "one", content: "Thread feature only" },
    ]);

    const result = await createSearchMemoryTool(tmpDir).execute({ query: "thread fork" }, makeCtx());

    expect(result.metadata?.ids).toEqual(["both", "one"]);
  });

  it("filters file names before opening unrelated bodies and still matches index titles", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await upsertMemory(tmpDir, { id: "rule.api", type: "feedback", name: "Approval", content: "Ask first" });
    // Following this loop would fail even an unrelated exact lookup.
    if (process.platform !== "win32") await symlink("loop.md", join(tmpDir, "loop.md"));
    const tool = createSearchMemoryTool(tmpDir);
    for (const filter of [{ id: "rule.api" }, { id_prefix: "rule." }]) {
      const result = await tool.execute({ ...filter, query: "approval" }, makeCtx());
      expect(result.metadata?.ids).toEqual(["rule.api"]);
    }
    for (const filter of [
      { id: "../outside" },
      { id: "rule.api", id_prefix: "other" },
      { id: "rule.api", query: "none" },
    ]) {
      expect((await tool.execute(filter, makeCtx())).metadata?.ids).toEqual([]);
    }
  });

  it("bounds broad results but can still recall omitted memories by ID", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const ids = Array.from({ length: 205 }, (_, i) => `note-${String(i).padStart(3, "0")}`);
    await Promise.all(
      ids.map((id) =>
        writeFile(
          join(tmpDir, `${id}.md`),
          `---\ntype: project\nmodified: "2026-01-01T00:00:00Z"\ndescription: ${"x".repeat(1000)}\n---\nshared ${id}`,
        ),
      ),
    );
    const tool = createSearchMemoryTool(tmpDir);
    const result = await tool.execute({ query: "shared" }, makeCtx());
    const displayed = result.metadata?.ids as string[];
    expect(result.metadata?.matchCount).toBe(ids.length);
    expect(displayed.length).toBeLessThan(ids.length);
    expect(displayed).toEqual(ids.slice(0, displayed.length));
    expect(result.output).toContain(`Showing ${displayed.length} of 205`);
    expect(result.output).not.toContain("note-204");
    expect(JSON.stringify(result.render)).not.toContain("note-204");
    expect((await tool.execute({ id: "note-204" }, makeCtx())).output).toContain("shared note-204");
    const nextPage = await tool.execute({ query: "shared", offset: displayed.length }, makeCtx());
    expect(nextPage.metadata?.ids).toEqual(ids.slice(displayed.length, 2 * displayed.length));
    expect(nextPage.metadata?.matchCount).toBe(ids.length);
    const last = await tool.execute({ query: "shared", offset: ids.length - 1 }, makeCtx());
    expect(last.metadata?.ids).toEqual(["note-204"]);
    expect(last.metadata?.nextOffset).toBeUndefined();
    expect((await tool.execute({ query: "shared", offset: ids.length }, makeCtx())).metadata?.ids).toEqual([]);
    expect(tool.parameters.safeParse({ query: "shared", offset: -1 }).success).toBe(false);
  });

  it("puts an exact ID or title ahead of newer body matches", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await upsertMemory(tmpDir, { id: "deploy-policy", name: "Release gates", type: "project", content: "Ask first" });
    await seed(tmpDir, [{ id: "archive", content: "Earlier deploy policy and release gates" }]);
    const tool = createSearchMemoryTool(tmpDir);
    for (const query of ["DEPLOY-policy", "release GATES"]) {
      const result = await tool.execute({ query }, makeCtx());
      expect(result.metadata?.ids).toEqual(["deploy-policy", "archive"]);
      expect(result.output).toContain("Release gates");
    }
  });

  it("shows a late keyword hit in context instead of an unrelated introduction", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const content = `${"Introduction. ".repeat(50)}For staging, require Release Approval before publishing.`;
    await seed(tmpDir, [{ id: "rules", description: "Deployment", content }]);
    const result = await createSearchMemoryTool(tmpDir).execute({ query: "release approval" }, makeCtx());
    expect(result.output).toContain("For staging, require Release Approval before publishing.");
    expect(result.output.length).toBeLessThan(content.length);
  });

  it("preserves Markdown structure when reading a note by ID before a rewrite", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const content = "Build steps:\n  - deploy  staging\n  - verify the channel";
    await seed(tmpDir, [{ id: "steps", content }]);
    const result = await createSearchMemoryTool(tmpDir).execute({ id: "steps" }, makeCtx());
    expect(result.output).toContain(content);
  });

  it("points to the original file when an exact lookup cannot fit the entire body", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    await seed(tmpDir, [{ id: "reference", content: `${"Details ".repeat(1000)}final rule`, description: "Guide" }]);
    const result = await createSearchMemoryTool(tmpDir).execute({ id: "reference" }, makeCtx());
    expect(result.output).toContain("Truncated: read reference.md");
    expect(result.output).not.toContain("final rule");
  });

  it("normalizes equivalent Unicode forms consistently for ranking and excerpts", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const content = `${"Background. ".repeat(40)}Preferred language: \uD55C\uAD6D\uC5B4`;
    await seed(tmpDir, [{ id: "language", description: "Replies", content }]);
    const query = "\uD55C\uAD6D\uC5B4".normalize("NFD");
    const result = await createSearchMemoryTool(tmpDir).execute({ query }, makeCtx());
    expect(result.output).toContain("Preferred language: \uD55C\uAD6D\uC5B4");
  });

  it("returns no matches cleanly", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "memory-search-"));
    const searchTool = createSearchMemoryTool(tmpDir);

    const result = await searchTool.execute({ query: "missing value" }, makeCtx());

    expect(result.output).toBe("No memory entries found");
    expect(result.metadata).toMatchObject({ matchCount: 0, ids: [] });
    expect(result.render?.outputSummary).toBe("No memory entries found");
  });
});
