// @summary Code mode tools (exec, exec_wait) and the model-facing tool assembly for tools.codeMode

import type { ToolGate } from "@diligent/core/agent";
import type { ProviderName } from "@diligent/core/provider-contract";
import type { Tool, ToolContext, ToolOutputFileStore, ToolResult } from "@diligent/core/tool-contract";
import { z } from "zod";
import { hasBuiltinBashWait, isYieldingBash, restrictBash, supportsPrivateBash } from "../bash";
import type { RuntimeToolHost } from "../capabilities";
import { createToolEndRenderPayloadFromInput } from "../render-strategies";
import { TOOL_CAPABILITIES } from "../tool-metadata";
import { applyToolSearch, type ToolSearchPolicy } from "../tool-search";
import {
  buildExecDescription,
  DEFAULT_MAX_OUTPUT_TOKENS,
  EXEC_TOOL_NAME,
  EXEC_WAIT_DESCRIPTION,
  EXEC_WAIT_TOOL_NAME,
  MIN_YIELD_TIME_MS,
  toCodeModeIdentifier,
} from "./description";
import type { CodeModeCellSnapshot, CodeModeSession, CodeModeToolBinding } from "./session";

export type CodeMode = "off" | "on" | "only";

/** Approximate bytes per token for the output budget, matching the provider-agnostic estimate elsewhere. */
const BYTES_PER_TOKEN = 4;

const ExecParams = z.object({
  code: z.string().min(1).describe("Raw JavaScript source, run as the body of an async function. No markdown fences."),
  yield_time_ms: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(`Wait interval in ms. Defaults to the session floor (${MIN_YIELD_TIME_MS} ms by default).`),
  max_output_tokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Token budget for the returned output. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS}.`),
});

const ExecWaitParams = z.object({
  cell_id: z.string().describe("Identifier of the running exec cell."),
  yield_time_ms: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Omit to wait for the result. Set a shorter wait in ms only to do other work before waiting again."),
  max_tokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Output token budget for this wait call. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS} tokens.`),
  terminate: z.boolean().optional().describe("True stops the running exec cell; false or omitted waits for output."),
});

/** Result metadata key carrying nested call records; history rebuilds nested tool items from it. */
export const CODE_MODE_METADATA_KEY = "codeMode";

export interface CodeModeResultMetadata {
  cellId: string;
  status: CodeModeCellSnapshot["status"];
  nestedCalls: CodeModeCellSnapshot["nestedCalls"];
}

export interface CodeModeAssemblyOptions {
  codeMode: CodeMode;
  session: CodeModeSession;
  outputStore?: ToolOutputFileStore;
  host?: RuntimeToolHost;
}

/**
 * Applies `tools.codeMode` to the agent's final tool list.
 * - `off`: unchanged.
 * - `on`: every tool stays direct; `exec`/`exec_wait` are added and can call the nested-eligible tools.
 * - `only`: nested-eligible tools are hidden from the model and reachable only through `exec`.
 * Tools flagged `codeModeDirect` and provider-native tools (`modelExposure`) are never nested.
 */
export function assembleModelTools(
  tools: Tool[],
  options: CodeModeAssemblyOptions,
  provider?: ProviderName,
  policy?: ToolSearchPolicy,
): Tool[] {
  if (options.codeMode !== "off") {
    tools = tools.filter((tool) => tool.name !== EXEC_TOOL_NAME && tool.name !== EXEC_WAIT_TOOL_NAME);
  }
  if (provider && policy) tools = applyToolSearch(tools, policy, provider);
  const canYieldBash = hasBuiltinBashWait(tools);
  const deferredTools = tools.filter((tool) => tool.exposure === "deferred");
  const eagerTools = tools.filter((tool) => tool.exposure !== "deferred");
  if (options.codeMode === "off") {
    options.session.refreshCatalog(new Map());
    if (canYieldBash || !tools.some(isYieldingBash)) return tools;
    return tools.map((tool) => (isYieldingBash(tool) ? restrictBash(tool, "foreground") : tool));
  }
  // biome-ignore lint/plugin/no-tiny-function: several filters must agree on which tools are nested
  const isNested = (tool: Tool) => !tool.modelExposure && !TOOL_CAPABILITIES[tool.name]?.codeModeDirect;
  const nestedTools = eagerTools
    .filter(isNested)
    .map((tool) => (isYieldingBash(tool) ? restrictBash(tool, "foreground") : tool));
  const eligibleDeferred = deferredTools
    .filter(isNested)
    .map((tool) => (isYieldingBash(tool) ? restrictBash(tool, "foreground") : tool));
  const allNested = new Map([...nestedTools, ...eligibleDeferred].map((tool) => [tool.name, tool]));
  options.session.refreshCatalog(allNested);
  const eagerBindings = bindNestedTools(nestedTools);
  const eagerRegistry = new Map(eagerBindings.map((binding) => [binding.name, allNested.get(binding.name)!]));
  function driver(ctx: ToolContext) {
    const loaded = eligibleDeferred.filter((tool) => ctx.branchAccess?.discovered.has(tool.name));
    let bindings = eagerBindings;
    let registry = eagerRegistry;
    if (loaded.length) {
      bindings = bindNestedTools([...nestedTools, ...loaded]);
      registry = new Map(bindings.map((binding) => [binding.name, allNested.get(binding.name)!]));
    }
    return {
      bindings,
      ctx,
      registry,
      outputStore: options.outputStore,
      host: options.host,
      canExport: tools.some((tool) => ["write", "apply_patch"].includes(tool.name)),
      canReadResult: tools.some((tool) => tool.name === "read_result"),
    };
  }
  const direct = eagerTools
    .filter(
      (tool) =>
        options.codeMode === "on" ||
        !isNested(tool) ||
        supportsPrivateBash(tool) ||
        (canYieldBash && isYieldingBash(tool)),
    )
    .map((tool) => {
      if (isYieldingBash(tool)) {
        if (options.codeMode === "only") tool = restrictBash(tool, canYieldBash ? "background-or-private" : "private");
        else if (!canYieldBash) tool = restrictBash(tool, "foreground");
      }
      return tool;
    });
  const exec: Tool<typeof ExecParams> = {
    name: EXEC_TOOL_NAME,
    description: buildExecDescription(
      options.codeMode,
      nestedTools,
      eagerTools.filter((tool) => !isNested(tool)),
    ),
    parameters: ExecParams,
    async execute(args, ctx) {
      const current = driver(ctx);
      const snapshot = await options.session.exec(args.code, current.bindings, current, args.yield_time_ms);
      return toToolResult(snapshot, args.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS, EXEC_TOOL_NAME, args);
    },
  };

  const execWait: Tool<typeof ExecWaitParams> = {
    name: EXEC_WAIT_TOOL_NAME,
    description: EXEC_WAIT_DESCRIPTION,
    parameters: ExecWaitParams,
    async execute(args, ctx) {
      const snapshot = await options.session.wait(args.cell_id, driver(ctx), {
        yieldTimeMs: args.yield_time_ms,
        terminate: args.terminate === true,
      });
      if (!snapshot) {
        return { output: `Unknown or finished exec cell ID ${args.cell_id}`, metadata: { error: true } };
      }
      return toToolResult(snapshot, args.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS, EXEC_WAIT_TOOL_NAME, args);
    },
  };

  return [...direct, exec, execWait, ...deferredTools].map((tool) =>
    isNested(tool) ? gateDirectTool(tool, options.session.gate) : tool,
  );
}

export { assembleModelTools as applyCodeMode };

function gateDirectTool(tool: Tool, gate: ToolGate): Tool {
  return {
    ...tool,
    async execute(args, ctx) {
      const release = await gate.acquire(tool.supportParallel === true, ctx.signal);
      try {
        return await tool.execute(args, ctx);
      } finally {
        release();
      }
    },
  };
}

/** Maps catalog names to guest identifiers; the first tool wins when two names normalize identically. */
function bindNestedTools(tools: Tool[]): CodeModeToolBinding[] {
  const bindings = new Map<string, CodeModeToolBinding>();
  for (const tool of tools) {
    const globalName = toCodeModeIdentifier(tool.name);
    if (!bindings.has(globalName))
      bindings.set(globalName, { globalName, name: tool.name, description: tool.description });
  }
  return [...bindings.values()];
}

function toToolResult(
  snapshot: CodeModeCellSnapshot,
  maxOutputTokens: number,
  toolName: string,
  input: unknown,
): ToolResult {
  const status = {
    running: `Script running with cell ID ${snapshot.cellId}`,
    completed: "Script completed",
    failed: "Script failed",
    terminated: "Script terminated",
  }[snapshot.status];
  const lines = [status, ...snapshot.texts];
  if (snapshot.error !== undefined) lines.push(`Script error:\n${snapshot.error}`);
  const metadata: CodeModeResultMetadata = {
    cellId: snapshot.cellId,
    status: snapshot.status,
    nestedCalls: snapshot.nestedCalls,
  };
  const output = lines.join("\n");
  const retainedRefs = snapshot.nestedCalls.flatMap((call) => {
    const descriptor = call.metadata?.retainedResult;
    if (descriptor && typeof descriptor === "object" && "ref" in descriptor && typeof descriptor.ref === "string")
      return [descriptor.ref];
    return [];
  });
  const isError = snapshot.status === "failed";
  return {
    output,
    ...(snapshot.images.length > 0 ? { outputImages: snapshot.images } : {}),
    render: createToolEndRenderPayloadFromInput({ toolName, input, output, isError }),
    metadata: {
      [CODE_MODE_METADATA_KEY]: metadata,
      ...(retainedRefs.length ? { retainedRefs } : {}),
      ...(isError ? { error: true } : {}),
    },
    truncateDirection: "head_tail",
    maxOutputBytes: maxOutputTokens * BYTES_PER_TOKEN,
  };
}
