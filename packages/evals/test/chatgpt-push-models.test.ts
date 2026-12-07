import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectChatGPTPushModels } from "../src/chatgpt-push-models";

async function select(before: string[], after: string[], headerChanged = false): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "chatgpt-catalog-"));
  try {
    const snapshots = [
      ["before", before, "v1"],
      ["after", after, headerChanged ? "v2" : "v1"],
    ] as const;
    for (const [name, ids, header] of snapshots) {
      const dir = join(root, name);
      await mkdir(dir);
      const cards = ids.map((modelId) => ({ modelId }));
      await writeFile(join(dir, "models.ts"), `export const CHATGPT_MODELS = ${JSON.stringify(cards)};`);
      await writeFile(join(dir, "headers.ts"), header);
    }
    return await selectChatGPTPushModels(join(root, "before"), join(root, "after"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a catalog change probes added model IDs but not retained or removed IDs", async () => {
  expect(await select(["removed", "same"], ["first-new", "same", "second-new"])).toEqual(["first-new", "second-new"]);
  expect(await select(["removed", "same"], ["same"])).toEqual([]);
});

test("a client header change probes all models still selectable after the push", async () => {
  expect(await select(["removed", "same"], ["new", "same"], true)).toEqual(["new", "same"]);
});
