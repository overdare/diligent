import type { ResponseInputItem, ResponseToolSearchOutputItemParam } from "openai/resources/responses/responses";
import { asObjectJsonSchema } from "../tool/input-schema";
import type { Message, ToolResultMessage } from "../types";
import { normalizeGeminiToolSchema } from "./provider/gemini/tool-schema";
import { buildFunctionTool } from "./provider/openai/tool-schema";
import { CLIENT_TOOL_SEARCH_NAME, type FunctionToolDefinition } from "./types";

type SearchProvider = "openai" | "chatgpt";
type WireTools = ResponseToolSearchOutputItemParam["tools"];

function loadedFunction(tool: FunctionToolDefinition, provider?: SearchProvider) {
  const definition = buildFunctionTool(tool);
  return { ...definition, strict: provider === "openai" ? false : null };
}

function resultItems(
  callId: string,
  tools: WireTools,
  status: "completed" | "incomplete",
  guidance?: string,
  nextOffset?: number,
): ResponseInputItem[] {
  const output: ResponseToolSearchOutputItemParam = {
    type: "tool_search_output",
    call_id: callId,
    execution: "client",
    status,
    tools,
  };
  if (nextOffset !== undefined) {
    const next = `More tools match. To load the next page, repeat the same search with offset=${nextOffset}.`;
    guidance = guidance ? `${guidance} ${next}` : next;
  }
  if (guidance === undefined) return [output];
  return [
    output,
    { type: "message", role: "user", content: [{ type: "input_text", text: `Tool search feedback: ${guidance}` }] },
  ];
}

export function isToolSearchResult(message: ToolResultMessage, hasNamedFunction = false): boolean {
  if (message.responsesItemType) return message.responsesItemType === "tool_search_call";
  if (message.loadedTools !== undefined) return true;
  if (message.toolName !== CLIENT_TOOL_SEARCH_NAME || hasNamedFunction) return false;
  const output = message.output;
  return (
    message.isError ||
    /^Loaded \d+ tool\(s\): /.test(output) ||
    output.startsWith("No deferred tools matched ") ||
    output.startsWith("No tools on this page at offset ") ||
    output === "Provide a search query." ||
    output === "[Aborted by user]" ||
    output === "[Cancelled]"
  );
}

export function toolSearchResultItems(
  callId: string,
  message?: ToolResultMessage,
  provider?: SearchProvider,
): ResponseInputItem[] {
  const loaded = message?.isError ? undefined : message?.loadedTools;
  const tools = (loaded ?? []).map((tool) => loadedFunction(tool, provider));
  let guidance: string | undefined;
  if (!tools.length) {
    if (message && (loaded !== undefined || message.isError)) guidance = message.output;
    else {
      const retry = "The search results are unavailable. Retry the interrupted search if you still need these tools.";
      guidance = message?.output ? `${message.output}\n${retry}` : retry;
    }
  }
  const nextOffset = message?.metadata?.nextOffset;
  return resultItems(
    callId,
    tools,
    loaded !== undefined ? "completed" : "incomplete",
    guidance,
    loaded !== undefined && typeof nextOffset === "number" ? nextOffset : undefined,
  );
}

export function estimateToolSearchResultChars(message: ToolResultMessage, provider: SearchProvider = "openai"): number {
  return JSON.stringify(toolSearchResultItems(message.toolCallId, message, provider)).length;
}

export function buildGeminiFunctionDeclaration(tool: FunctionToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: asObjectJsonSchema(normalizeGeminiToolSchema(tool.inputSchema, Infinity)),
  };
}

export function countFittingToolSearchResults(
  tools: readonly FunctionToolDefinition[],
  page: {
    callId: string;
    offset: number;
    hasMore: boolean;
    maxBytes: number;
    provider: SearchProvider | "gemini";
  },
): number {
  if (page.provider === "gemini") {
    let bytes = Buffer.byteLength(JSON.stringify({ functionDeclarations: [] }));
    let fitting = 0;
    for (const [index, tool] of tools.entries()) {
      bytes += Buffer.byteLength(JSON.stringify(buildGeminiFunctionDeclaration(tool))) + (index === 0 ? 0 : 1);
      if (bytes > page.maxBytes) break;
      fitting = index + 1;
    }
    return fitting;
  }
  let toolBytes = 0;
  let fitting = 0;
  for (const [index, tool] of tools.entries()) {
    toolBytes += Buffer.byteLength(JSON.stringify(loadedFunction(tool, page.provider))) + (index === 0 ? 0 : 1);
    if (toolBytes > page.maxBytes) break;
    const count = index + 1;
    const nextOffset = count < tools.length || page.hasMore ? page.offset + count : undefined;
    const frame = resultItems(page.callId, [], "completed", undefined, nextOffset);
    if (toolBytes + Buffer.byteLength(JSON.stringify(frame)) <= page.maxBytes) fitting = count;
  }
  return fitting;
}

export function getDiscoveredTools(messages: Message[]): Map<string, FunctionToolDefinition> {
  const tools = new Map<string, FunctionToolDefinition>();
  for (const message of messages) {
    if (message.role !== "tool_result" || message.toolName !== CLIENT_TOOL_SEARCH_NAME || message.isError) continue;
    for (const tool of message.loadedTools ?? []) tools.set(tool.name, tool);
  }
  return tools;
}
