// @summary Automatic recall selects a small, relevant set from the live project index.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recallMemory } from "../../src/memory/recall";
import { upsertMemory } from "../../src/memory/repository";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "memory-recall-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("matches complete tokens without excluding words that are also project terms", async () => {
  await upsertMemory(dir, { id: "pr-style", type: "feedback", content: "Keep the review summary short" });
  await upsertMemory(dir, { id: "project", type: "project", content: "Project background" });
  const result = await recallMemory(dir, "Open a PR");
  expect(result).toContain("Keep the review summary short");
  expect(result).not.toContain("Project background");
  expect(await recallMemory(dir, "Project")).toContain("Project background");
  expect(await recallMemory(dir, "!!!")).toBeUndefined();
});

test("does not strip a word ending to recall a different topic", async () => {
  await upsertMemory(dir, { id: "city", name: "\uACE0\uC591", type: "reference", content: "City guide" });
  await upsertMemory(dir, { id: "animal", name: "\uACE0\uC591\uC774", type: "reference", content: "Cat care" });
  const result = await recallMemory(dir, "\uACE0\uC591\uC774");
  expect(result).toContain("Cat care");
  expect(result).not.toContain("City guide");
});

test("ranks the strongest match first, bounds excerpts and skips repeated links and duplicate bodies", async () => {
  for (const id of ["release-a", "release-b", "release-c", "release-d", "release-policy"]) {
    await upsertMemory(dir, { id, description: "Packaging", type: "feedback", content: `${id} ${"x".repeat(5000)}` });
  }
  const result = await recallMemory(dir, "release policy");
  expect(result).toContain("release-policy");
  expect(result!.indexOf("release-policy")).toBeLessThan(result!.indexOf("release-a"));
  expect(result).not.toContain("release-c");
  expect(result!.length).toBeLessThan(2000);
  await upsertMemory(dir, { id: "guide", type: "reference", content: "Check signing keys" });
  await upsertMemory(dir, { id: "copy", type: "reference", content: "Check signing keys" });
  await writeFile(
    join(dir, "MEMORY.md"),
    "- [Guide](guide.md) — signing keys\n- [Guide](guide.md)\n- [Copy](copy.md) — signing keys\n",
  );
  expect((await recallMemory(dir, "verify signing keys"))?.match(/Check signing keys/g)).toHaveLength(1);
});

test("recalls matching context late in a note and respects small injection budgets", async () => {
  const content = `${"Context. ".repeat(100)}Publish release tags only after verification.`;
  await upsertMemory(dir, { id: "release", description: "Tag policy", type: "feedback", content });
  expect(await recallMemory(dir, "release")).toContain("Publish release tags only after verification.");
  expect(await recallMemory(dir, "release", { injectionBudget: 10 })).toBeUndefined();
});

test("looks beyond the startup prefix without following invalid, missing or linked files", async () => {
  await upsertMemory(dir, { id: "deploy", type: "feedback", content: "Check the target first" });
  await writeFile(join(dir, "bad.md"), "untyped");
  if (process.platform !== "win32") await symlink("deploy.md", join(dir, "link.md"));
  await writeFile(
    join(dir, "MEMORY.md"),
    `${"# Notes\n".repeat(250)}- [Deploy](deploy.md)\n- [Private](../outside.md)\n- [Private](bad.md)\n- [Private](gone.md)\n- [Private](link.md)\n`,
  );
  expect(await recallMemory(dir, "deploy")).toContain("Check the target first");
  expect(await recallMemory(dir, "private")).toBeUndefined();
});
