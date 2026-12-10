// @summary Human-only retained result inspection, continuation and streaming download
import { downloadResult } from "@diligent/runtime/infrastructure";
import type { Command } from "../types";

export const resultCommand: Command = {
  name: "result",
  description:
    "Inspect a tool result: /result <ref> [JSON Pointer] [--cursor cursor] or /result <ref> --save <new local file>",
  supportsArgs: true,
  availableDuringTask: true,
  handler: async (args, ctx) => {
    const input = /^(\S+)(?:\s+(.*))?$/s.exec(args?.trim() ?? "");
    const threadId = ctx.threadId,
      rpc = ctx.app.getRpcClient?.();
    if (!input || !threadId || !rpc) {
      ctx.displayError("Usage: /result <ref> [JSON Pointer] [--cursor cursor] | --save <new local file>");
      return;
    }
    const [, ref, options = ""] = input;
    try {
      if (options.startsWith("--save ")) {
        const path = options.slice(7).trim();
        await downloadResult(path, (cursor) => rpc.request("result/read", { threadId, ref, byteMode: true, cursor }));
        ctx.displayLines([`Saved ${path}`]);
        return;
      }
      const [pointer, cursor] = options.split(/(?:^|\s+)--cursor\s+/);
      const page = await rpc.request("result/read", { threadId, ref, pointer: pointer || undefined, cursor });
      const value = typeof page.value === "string" ? page.value : JSON.stringify(page.value, null, 2);
      ctx.displayLines([
        value,
        ...(page.cursor ? [`Next: /result ${ref} ${pointer ? `${pointer} ` : ""}--cursor ${page.cursor}`] : []),
      ]);
    } catch (error) {
      ctx.displayError(error instanceof Error ? error.message : String(error));
    }
  },
};
