// @summary Download result/read byte pages to a user-chosen local file without holding the payload in memory
import { link, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function downloadResult(
  path: string,
  page: (cursor?: string) => Promise<{ value: unknown; cursor?: string; complete: boolean }>,
) {
  const temporary = await mkdtemp(join(dirname(path), ".diligent-download-"));
  try {
    const staged = join(temporary, "data");
    const handle = await open(staged, "wx", 0o600);
    try {
      let cursor: string | undefined;
      do {
        const next = await page(cursor);
        if (typeof next.value !== "string" || (!next.complete && (!next.cursor || next.cursor === cursor)))
          throw new Error("Invalid byte page");
        await handle.writeFile(Buffer.from(next.value, "base64"));
        cursor = next.complete ? undefined : next.cursor;
      } while (cursor);
    } finally {
      await handle.close();
    }
    await link(staged, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
