import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resultCommand } from "../../../../src/tui/commands/builtin/result";
import type { CommandContext } from "../../../../src/tui/commands/types";

test("human paging keeps the pointer and downloads exact bytes without overwriting an existing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "result-client-"));
  const lines: string[] = [];
  const errors: string[] = [];
  const requests: unknown[] = [];
  const ctx = {
    threadId: "thread",
    displayLines: (s: string[]) => lines.push(...s),
    displayError: (s: string) => errors.push(s),
    app: {
      getRpcClient: () => ({
        request: async (method: string, p: { pointer?: string; cursor?: string; byteMode?: boolean }) => {
          requests.push([method, p]);
          if (!p.byteMode) return { value: "a page", complete: false, cursor: "next" };
          return { value: p.cursor ? "AP8=" : "YWJj", complete: !!p.cursor, cursor: p.cursor ? undefined : "next" };
        },
      }),
    },
  } as unknown as CommandContext;
  try {
    await resultCommand.handler("r /a", ctx);
    expect(lines).toContain("Next: /result r /a --cursor next");
    await resultCommand.handler(lines.at(-1)!.split("/result ")[1], ctx);
    expect(requests.at(-1)).toEqual(["result/read", { threadId: "thread", ref: "r", pointer: "/a", cursor: "next" }]);
    const file = join(dir, "raw bytes");
    await resultCommand.handler(`r --save ${file}`, ctx);
    expect([...(await readFile(file))]).toEqual([97, 98, 99, 0, 255]);
    await resultCommand.handler(`r --save ${file}`, ctx);
    expect(errors.join("")).toContain("EEXIST");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
