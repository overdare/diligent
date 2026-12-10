// @summary Code mode prompt surface: exec/exec_wait descriptions and TypeScript declarations for nested tools

import type { Tool } from "@diligent/core/tool-contract";
import { toToolInputSchema } from "@diligent/core/tool-contract";

export const EXEC_TOOL_NAME = "exec";
export const EXEC_WAIT_TOOL_NAME = "exec_wait";
/** Default floor for timed yields; completion, steering and `yield_control()` can return sooner. */
export const MIN_YIELD_TIME_MS = 30_000;
export const DEFAULT_MAX_WAIT_TIME_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;

const MAX_SCHEMA_DEPTH = 6;

const EXEC_DESCRIPTION = `Run JavaScript code to orchestrate/compose tool calls.
- Put a sequence of dependent steps in one script. When code can decide the next step from a tool result, check that result in JavaScript and keep going: parse it, branch, retry, or stop. Return to the model only when a result is unexpected or needs your judgment (report with \`text()\` and call \`exit()\`, or throw). One \`exec\` per tool call costs a full model turn per step.
- Step through one call per \`exec\` only when you cannot choose the next call before seeing the result, such as when exploring an unfamiliar UI, tree, or API.
- \`code\` is evaluated as the body of an async function in a fresh, isolated JavaScript context, so top-level \`await\` works.
- Nested tools are available on the global \`tools\` object, for example \`await tools.read({ file_path: "/abs/path" })\`. Tool names are exposed as JavaScript identifiers (characters outside [A-Za-z0-9_$] become \`_\`).
- Nested tools take one JSON object and resolve to text (up to 8 MiB); failed calls reject. A successful tool search makes newly discovered eligible tools available in the next cell.
- For retained text or JSON call \`const r = await tools.name.result(args)\` once or \`results.open(ref)\` to reuse a previous call. Use \`for await (const item of r.items("/array"))\` to calculate over JSON without sending it to the model, or \`await r.saveAs("relative/path")\` to export. Direct \`read_result\` inspects a bounded page. Images remain attachments.
- Tool outputs are text, usually formatted for reading. Call \`JSON.parse\` only on output a tool documents as JSON; otherwise process it as a string.
- Nested tools run with the same approvals and permissions as direct tool calls. Independent calls may run concurrently with \`Promise.all\`; tools that are not parallel-safe still run one at a time.
- Runs plain JavaScript only: no Node or Bun APIs, require, native import() in the script, direct file system, network, or console. Use \`tools\` for I/O.
- \`code\` is raw JavaScript source, not JSON, quoted strings, or markdown code fences. Write multi-line text (shell heredocs, file contents, patches, reports) as template literals (\`\` \`...\` \`\`); a raw line break inside "..." or '...' is a SyntaxError.
- \`exec\` waits until the script finishes, calls \`yield_control()\`, steering arrives, or \`yield_time_ms\` elapses. The interval defaults to the session floor (${MIN_YIELD_TIME_MS} ms by default); shorter requests are raised to the floor and longer ones are capped at the session maximum (${DEFAULT_MAX_WAIT_TIME_MS} ms by default). Finished results come back in this call, so do not shorten the wait to poll. A running script keeps making its nested tool calls in the background until the current turn ends; calls requested after that wait for the next \`${EXEC_WAIT_TOOL_NAME}\`. Before ending your turn, wait on a cell whose remaining steps (cleanup, stop, capture) must happen on time.
- Your direct calls of tools that are not parallel-safe wait for the script's in-progress non-parallel nested call, and vice versa.
- \`max_output_tokens\` sets the token budget for the returned output. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS} tokens.
- When the script finishes, its context ends and unawaited promises and pending nested calls are discarded.
- A non-undefined value returned from the top level is appended to the output like \`text(value)\`.

- Global helpers:
- \`exit()\`: Immediately ends the current script successfully (like an early return from the top level).
- \`text(value: string | number | boolean | undefined | null)\`: Appends a text item. Non-string values are stringified with \`JSON.stringify(...)\` when possible.
- \`image(imageUrlOrItem: string | { image_url: string })\`: Appends an image item. \`image_url\` must be a base64-encoded \`data:\` URL (png, jpeg, gif, or webp).
- \`await importModule("./helpers.js")\`: Loads a JavaScript ES module via the session's read tool and returns its exports. Put functions you reuse across cells or sessions in a module file written with the file tools. Do not keep function source in \`store\` and rebuild it with \`eval(load(...))\`. Relative paths use forward slashes and start at the session cwd, even inside a module. Use static imports for siblings. Modules share the guest globals; each load reads current files.
- \`store(key: string, value: any)\`: Stores a JSON-serializable data value (not code) under a string key for later \`exec\` calls in the same session.
- \`load(key: string)\`: Returns the stored value for a string key, or \`undefined\` if it is missing.
- \`setTimeout(callback: () => void, delayMs?: number)\`: Schedules a callback and returns a timeout id. Pending timeouts do not keep \`exec\` alive by themselves; await an explicit promise if you need to wait for one.
- \`clearTimeout(timeoutId?: number)\`: Cancels a timeout created by \`setTimeout\`.
- \`ALL_TOOLS\`: Metadata for the nested tools as \`{ name, description }\` entries.
- \`yield_control()\`: Returns the accumulated output to the model immediately while the script keeps running.

The result starts with one status line: \`Script completed\`, \`Script failed\` (followed by the script error), \`Script terminated\`, or \`Script running with cell ID <id>\`. Use \`${EXEC_WAIT_TOOL_NAME}\` only for the last case.`;

export const EXEC_WAIT_DESCRIPTION = `Waits on a yielded \`${EXEC_TOOL_NAME}\` cell and returns new output or completion.
- Use \`${EXEC_WAIT_TOOL_NAME}\` only after \`${EXEC_TOOL_NAME}\` returns \`Script running with cell ID ...\`.
- \`cell_id\` identifies the running \`${EXEC_TOOL_NAME}\` cell to resume.
- When waiting is your only next step, omit \`yield_time_ms\`. The wait returns on completion, failure, termination, \`yield_control()\`, or queued steering, with a maximum of ${DEFAULT_MAX_WAIT_TIME_MS} ms for a running cell by default.
- Pass a shorter \`yield_time_ms\` only if you have other work to do before waiting again. Explicit waits are clamped to the session's minimum (default ${MIN_YIELD_TIME_MS} ms) and maximum.
- \`${EXEC_WAIT_TOOL_NAME}\` is not parallel-safe: later tool calls in the same batch cannot start until the wait returns.
- \`max_tokens\` limits how much new output this call returns. Defaults to ${DEFAULT_MAX_OUTPUT_TOKENS} tokens.
- \`terminate: true\` stops the running cell; false or omitted waits for output.
- Returns only the new output since the last yield, or the final completion or termination result for that cell.
- If the cell is still running, \`${EXEC_WAIT_TOOL_NAME}\` may yield again with the same \`cell_id\`.
- A running cell keeps making nested tool calls without a wait until the current turn ends; later calls run under the next wait.`;

/** Normalizes a catalog tool name into the identifier used on the guest `tools` object. */
export function toCodeModeIdentifier(name: string): string {
  const identifier = name.replace(/^[^A-Za-z_$]/, "_").replace(/[^A-Za-z0-9_$]/g, "_");
  return identifier || "_";
}

/**
 * Builds the `exec` description. In `only` mode the nested tools are hidden from the model's tool
 * list, so their descriptions and TypeScript declarations move into this description.
 */
export function buildExecDescription(codeMode: "on" | "only", nestedTools: Tool[], directOnlyTools: Tool[]): string {
  let directOnly: string = "";
  if (directOnlyTools.length) {
    directOnly = `These tools must be called directly, not through \`tools\`: ${directOnlyTools.map((tool) => `\`${tool.name}\``).join(", ")}.`;
  }
  if (codeMode === "on") {
    return [
      EXEC_DESCRIPTION,
      "Only tools listed in `ALL_TOOLS` are callable through `tools`, with the same input object as their direct calls.",
      directOnly,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const sections = nestedTools.map((tool) => {
    const globalName = toCodeModeIdentifier(tool.name);
    const heading = globalName === tool.name ? `### \`${globalName}\`` : `### \`${globalName}\` (\`${tool.name}\`)`;
    const declaration = `declare const tools: { ${globalName}(args: ${renderJsonSchemaType(toToolInputSchema(tool), 1)}): Promise<string>; };`;
    return `${heading}\n${tool.description.trim()}\n\n\`\`\`ts\n${declaration}\n\`\`\``;
  });
  return [EXEC_DESCRIPTION, directOnly, "## Nested tools", ...sections].filter(Boolean).join("\n\n");
}

/** Renders a JSON Schema as a TypeScript type expression for model-facing declarations. */
export function renderJsonSchemaType(schema: unknown, indentLevel = 0, depth = 0): string {
  if (!schema || typeof schema !== "object" || depth > MAX_SCHEMA_DEPTH) return "unknown";
  const node = schema as Record<string, unknown>;

  if ("const" in node) return JSON.stringify(node.const);
  if (Array.isArray(node.enum)) return node.enum.map((value) => JSON.stringify(value)).join(" | ") || "never";
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = node[key];
    if (Array.isArray(variants) && variants.length > 0)
      return variants.map((variant) => renderJsonSchemaType(variant, indentLevel, depth + 1)).join(" | ");
  }
  if (Array.isArray(node.allOf) && node.allOf.length > 0)
    return node.allOf.map((part) => renderJsonSchemaType(part, indentLevel, depth + 1)).join(" & ");
  if (Array.isArray(node.type))
    return node.type.map((type) => renderJsonSchemaType({ ...node, type }, indentLevel, depth + 1)).join(" | ");

  switch (node.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const item = renderJsonSchemaType(node.items, indentLevel, depth + 1);
      return /^[\w.$]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
  }
  if (node.type === "object" || node.properties) return renderObjectType(node, indentLevel, depth);
  return "unknown";
}

function renderObjectType(node: Record<string, unknown>, indentLevel: number, depth: number): string {
  let properties: [string, unknown][];
  if (node.properties && typeof node.properties === "object") {
    properties = Object.entries(node.properties as Record<string, unknown>);
  } else {
    properties = [];
  }
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const additional = node.additionalProperties;
  if (properties.length === 0) {
    if (additional && typeof additional === "object") {
      return `Record<string, ${renderJsonSchemaType(additional, indentLevel, depth + 1)}>`;
    }
    return "Record<string, unknown>";
  }

  const indent = "  ".repeat(indentLevel);
  const lines = properties.map(([key, value]) => {
    const name = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
    let description: string = "";
    if (value && typeof value === "object" && typeof (value as { description?: unknown }).description === "string") {
      description = (value as { description: string }).description.replace(/\s+/g, " ").replace(/\*\//g, "* /").trim();
    }
    const comment = description ? `${indent}  /** ${description} */\n` : "";
    const optional = required.has(key) ? "" : "?";
    return `${comment}${indent}  ${name}${optional}: ${renderJsonSchemaType(value, indentLevel + 1, depth + 1)};`;
  });
  if (additional && typeof additional === "object") {
    lines.push(`${indent}  [key: string]: ${renderJsonSchemaType(additional, indentLevel + 1, depth + 1)};`);
  }
  return `{\n${lines.join("\n")}\n${indent}}`;
}
