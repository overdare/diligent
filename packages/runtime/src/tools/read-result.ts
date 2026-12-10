// @summary Read a bounded page from an already-produced public result on the active session branch
import type { RetainedResultStore, Tool, ToolContext } from "@diligent/core/tool-contract";
import { z } from "zod";

const visible = Symbol("read_result visibility");
type ReadContext = ToolContext & { [visible]?: ReadonlySet<string> };

/** Bind only the result reader, after parent/child tool selection and host transforms. */
export function bindResultReader(tool: Tool, refs: () => ReadonlySet<string>): Tool {
  return {
    ...tool,
    execute(args, ctx) {
      const readContext: ReadContext = { ...ctx, [visible]: refs() };
      return tool.execute(args, readContext);
    },
  };
}

export function resultSession(ctx: ToolContext, ref: string, refs: ReadonlySet<string> | undefined): string {
  if (!ctx.sessionId || !refs?.has(ref)) throw new Error("result_unavailable: not on this session branch");
  return ctx.sessionId;
}
const params = z.object({ ref: z.string().min(1), pointer: z.string().optional(), cursor: z.string().optional() });
export function createReadResultTool(store: RetainedResultStore): Tool<typeof params> {
  return {
    name: "read_result",
    description:
      "Inspect actual contents of an earlier tool result by ref. Use an optional JSON Pointer to select a value or repeat with the returned cursor and same pointer for more. Never reruns the original tool.",
    parameters: params,
    supportParallel: true,
    async execute({ ref, ...options }, ctx: ReadContext) {
      const page = await store.page(resultSession(ctx, ref, ctx[visible]), ref, options, ctx.signal);
      return { output: JSON.stringify(page) };
    },
  };
}
