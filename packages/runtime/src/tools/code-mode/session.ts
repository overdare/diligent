// @summary Code mode session: owns exec cells (Bun Workers), the cross-exec store, the agent tool gate, and nested tool dispatch

import { resolve } from "node:path";
import { ToolGate } from "@diligent/core/agent";
import type { AssistantMessage, ImageBlock, Message, ToolResultMessage } from "@diligent/core/message-contract";
import type { ToolContext, ToolOutputFileStore, ToolRegistry } from "@diligent/core/tool-contract";
import { executeTool } from "@diligent/core/tool-contract";
import { RetainedResultSchema, SUPPORTED_IMAGE_MEDIA_TYPES, type SupportedImageMediaType } from "@diligent/protocol";
import { type RuntimeToolHost, requestToolApprovalOutcome, resolveRejectedApproval } from "../capabilities";
import { RAW_TEXT_READ } from "../read";
import { resultSession } from "../read-result";
import { DEFAULT_MAX_WAIT_TIME_MS, MIN_YIELD_TIME_MS } from "./description";
import { type CodeModeHostMessage, type CodeModeWorkerMessage, codeModeWorkerMain } from "./worker";

/** Live (yielded) cells kept per session; starting another evicts the least recently driven one. */
const MAX_LIVE_CELLS = 8;
/**
 * Nested outputs are persisted in the parent result for history rendering only, so they are capped. Longer
 * outputs are saved whole through the output store and the record keeps the file path.
 */
const MAX_PERSISTED_NESTED_OUTPUT_CHARS = 8_000;
/**
 * Byte cap for a nested result handed to the guest script. The model-facing 50 KB cap does not apply inside
 * scripts (only the `exec` result the model sees is truncated); this bound only keeps worker memory finite.
 * Larger outputs are truncated head+tail and spilled whole to the output store.
 */
export const MAX_GUEST_TOOL_OUTPUT_BYTES = 8 * 1024 * 1024;
/**
 * Images that nested tools return (screenshots) attach to the `exec`/`exec_wait` result that reports them,
 * so the model sees them without another tool call. Each result admits at most this many, and at most
 * MAX_FORWARDED_NESTED_IMAGE_CHARS of base64 data; later images are only counted.
 */
export const MAX_FORWARDED_NESTED_IMAGES = 8;
const MAX_FORWARDED_NESTED_IMAGE_CHARS = 16 * 1024 * 1024;

/** The tool call awaiting a cell (`exec` or `exec_wait`); nested calls run under its context. */
export interface CodeModeDriver {
  ctx: ToolContext;
  /** Tools callable from the guest `tools` object, keyed by catalog name. */
  registry: ToolRegistry;
  outputStore?: ToolOutputFileStore;
  host?: RuntimeToolHost;
  canExport?: boolean;
  canReadResult?: boolean;
  readableResults?: Set<string>;
}

/** One nested call, persisted in a later driving call's result metadata so history can rebuild nested items. */
export interface CodeModeNestedCallRecord {
  toolCallId: string;
  /** The `exec`/`exec_wait` call whose context dispatched this call; history groups the call under it. */
  parentToolCallId: string;
  toolName: string;
  input: unknown;
  /** Output as shown in history; capped at MAX_PERSISTED_NESTED_OUTPUT_CHARS. */
  output: string;
  /** Where the complete output was saved when `output` is capped. */
  fullOutputPath?: string;
  /** Tool-owned result data, including canonical MCP payloads; never sent to guest scripts. */
  metadata?: Record<string, unknown>;
  isError: boolean;
  startedAt: number;
  durationMs: number;
}

export type CodeModeCellStatus = "running" | "completed" | "failed" | "terminated";

/** Output accumulated since the previous yield, plus the cell state when the driver detached. */
export interface CodeModeCellSnapshot {
  cellId: string;
  status: CodeModeCellStatus;
  texts: string[];
  images: ImageBlock[];
  error?: string;
  nestedCalls: CodeModeNestedCallRecord[];
}

export interface CodeModeToolBinding {
  /** JavaScript identifier on the guest `tools` object. */
  globalName: string;
  name: string;
  description: string;
}

/**
 * Context nested calls dispatch under: the cell's latest driver. After the driver yields it stays attached
 * while the driver's run is open, so the script keeps running its nested calls in the background.
 */
interface Dispatcher extends CodeModeDriver {
  nextNestedIndex: number;
  /** Removes the run listeners registered for this dispatcher. */
  release: () => void;
}

type PendingToolCall = Extract<CodeModeWorkerMessage, { type: "tool_call" }>;

let workerUrl: string | undefined;

function createWorker(): Worker {
  workerUrl ??= URL.createObjectURL(
    new Blob([`(${codeModeWorkerMain.toString()})()`], { type: "application/javascript" }),
  );
  const worker = new Worker(workerUrl);
  // Yielded cells may idle across turns; they must not keep the host process alive.
  // Bun implements Worker#unref, but its types resolve to the DOM Worker declaration.
  (worker as Worker & { unref(): void }).unref();
  return worker;
}

class CodeModeCell {
  status: CodeModeCellStatus = "running";
  lastDrivenAt = Date.now();
  private readonly worker = createWorker();
  private readonly queue: PendingToolCall[] = [];
  private readonly inFlight = new Set<AbortController>();
  private texts: string[] = [];
  private images: ImageBlock[] = [];
  private nestedCalls: CodeModeNestedCallRecord[] = [];
  /** Nested-tool images admitted to, or left out of, the result being accumulated. */
  private forwardedImages = { count: 0, chars: 0, omitted: 0 };
  private error: string | undefined;
  private dispatcher: Dispatcher | undefined;
  private awaited = false;
  private yieldRequested = false;
  private wake: (() => void) | undefined;

  constructor(
    readonly id: string,
    code: string,
    tools: CodeModeToolBinding[],
    private readonly cwd: string,
    private readonly store: Map<string, string>,
    private readonly gate: ToolGate,
    private readonly initialRegistry: ToolRegistry,
    private readonly isCurrent: (name: string) => boolean,
  ) {
    this.worker.onmessage = (event: MessageEvent<CodeModeWorkerMessage>) => this.handleMessage(event.data);
    this.worker.onerror = (event) => this.finish("failed", event.message || "exec worker crashed");
    this.post({ type: "start", code, cwd, tools, store: Object.fromEntries(store) });
  }

  /** True while an `exec`/`exec_wait` call is waiting on this cell. */
  get isAwaited(): boolean {
    return this.awaited;
  }

  /**
   * Waits on the cell under `driver` until it finishes, yields (guest request, steering or timeout), or the
   * driver aborts. A yield returns at once: the driver stays attached and the script keeps dispatching nested
   * calls until the driver's run closes; their records reach the next driving call's result.
   */
  async drive(driver: CodeModeDriver, yieldTimeMs: number, maxWaitTimeMs: number): Promise<CodeModeCellSnapshot> {
    this.awaited = true;
    this.lastDrivenAt = Date.now();
    this.yieldRequested = false;
    const { signal, steeringSignal, runScope } = driver.ctx;
    // biome-ignore lint/plugin/no-tiny-function: listener identity: added and removed by reference
    const onAbort = () => this.terminate();
    signal.addEventListener("abort", onAbort, { once: true });
    steeringSignal?.addEventListener("abort", this.notify, { once: true });
    if (signal.aborted) this.terminate();
    try {
      if (this.status === "running") this.attach(driver);
      const deadline = this.lastDrivenAt + yieldTimeMs;
      while (this.status === "running" && !this.yieldRequested && !steeringSignal?.aborted && Date.now() < deadline) {
        await this.waitForChange(deadline - Date.now());
      }
      // Without a run scope, queue new calls for the next driver. Drain existing calls only while there
      // is time left and the model is not needed for steering.
      if (this.status === "running" && !runScope) this.detach();
      while (this.inFlight.size && this.status !== "terminated") {
        if (this.status === "running") {
          const remaining = this.lastDrivenAt + maxWaitTimeMs - Date.now();
          if (runScope || steeringSignal?.aborted || remaining <= 0) break;
          await this.waitForChange(remaining);
        } else {
          // This is the last result for a finished cell: collect its aborted nested calls even past the cap.
          await this.waitForChange();
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      steeringSignal?.removeEventListener("abort", this.notify);
      this.awaited = false;
      this.lastDrivenAt = Date.now();
    }
    return this.takeSnapshot();
  }

  terminate(): void {
    this.finish("terminated");
  }

  private attach(driver: CodeModeDriver): void {
    this.detach();
    const dispatcher: Dispatcher = { ...driver, nextNestedIndex: 0, release: () => {} };
    const runScope = driver.ctx.runScope;
    if (runScope) {
      // A closing run accepts no new work: later calls wait for the next driver. Aborting the run stops the
      // script, as aborting its driving call does.
      const onClosing = () => {
        if (this.dispatcher === dispatcher) this.detach();
      };
      // biome-ignore lint/plugin/no-tiny-function: listener identity: added and removed by reference
      const onRunAbort = () => this.terminate();
      runScope.closing.addEventListener("abort", onClosing, { once: true });
      runScope.signal.addEventListener("abort", onRunAbort, { once: true });
      dispatcher.release = () => {
        runScope.closing.removeEventListener("abort", onClosing);
        runScope.signal.removeEventListener("abort", onRunAbort);
      };
    }
    this.dispatcher = dispatcher;
    for (const call of this.queue.splice(0)) this.dispatch(call, dispatcher);
  }

  private detach(): void {
    this.dispatcher?.release();
    this.dispatcher = undefined;
  }

  private takeSnapshot(): CodeModeCellSnapshot {
    const { omitted } = this.forwardedImages;
    if (omitted > 0) {
      this.texts.push(
        `[${omitted} nested tool image${omitted === 1 ? "" : "s"} not attached: the per-result image limit was reached; their tool outputs still name any saved files]`,
      );
    }
    const snapshot: CodeModeCellSnapshot = {
      cellId: this.id,
      status: this.status,
      texts: this.texts,
      images: this.images,
      nestedCalls: this.nestedCalls,
      ...(this.error !== undefined ? { error: this.error } : {}),
    };
    this.texts = [];
    this.images = [];
    this.nestedCalls = [];
    this.forwardedImages = { count: 0, chars: 0, omitted: 0 };
    return snapshot;
  }

  /** Attaches a nested call's images to the pending result, labelled so the model can attribute them. */
  private forwardNestedImages(images: readonly ImageBlock[], toolName: string, toolCallId: string): void {
    const budget = this.forwardedImages;
    for (const image of images) {
      const chars = image.source.data.length;
      if (budget.count >= MAX_FORWARDED_NESTED_IMAGES || budget.chars + chars > MAX_FORWARDED_NESTED_IMAGE_CHARS) {
        budget.omitted++;
        continue;
      }
      budget.count++;
      budget.chars += chars;
      this.images.push(image);
      this.texts.push(`[image ${budget.count} attached from ${toolName} (${toolCallId})]`);
    }
  }

  private waitForChange(timeoutMs?: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => this.notify(), Math.max(0, timeoutMs));
    this.wake = () => {
      clearTimeout(timer);
      resolve();
    };
    return promise;
  }

  private readonly notify = (): void => {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  };

  private finish(status: Exclude<CodeModeCellStatus, "running">, error?: string): void {
    if (this.status !== "running") return;
    this.status = status;
    this.error = error;
    this.worker.terminate();
    this.detach();
    if (status !== "terminated") {
      // Like an ended isolate, a finished script discards its unawaited nested calls.
      for (const controller of this.inFlight) controller.abort();
    }
    this.notify();
  }

  private post(message: CodeModeHostMessage): void {
    if (this.status === "running") this.worker.postMessage(message);
  }

  private handleMessage(message: CodeModeWorkerMessage): void {
    if (this.status !== "running") return;
    switch (message.type) {
      case "tool_call":
        if (this.dispatcher) this.dispatch(message, this.dispatcher);
        else this.queue.push(message);
        return;
      case "text":
        this.texts.push(message.text);
        return;
      case "image": {
        const image = parseImageDataUrl(message.imageUrl);
        if (image) this.images.push(image);
        else
          this.texts.push(
            `[image() ignored: expected a base64 data: URL with one of ${SUPPORTED_IMAGE_MEDIA_TYPES.join(", ")}]`,
          );
        return;
      }
      case "store":
        this.store.set(message.key, message.value);
        return;
      case "yield":
        this.yieldRequested = true;
        this.notify();
        return;
      case "done":
        this.finish(message.error === undefined ? "completed" : "failed", message.error);
        return;
    }
  }

  private dispatch(call: PendingToolCall, dispatcher: Dispatcher): void {
    const controller = new AbortController();
    const settled = this.runNestedCall(call, dispatcher, controller.signal).finally(() => {
      this.inFlight.delete(controller);
      this.notify();
    });
    this.inFlight.add(controller);
    // The run stays open until the call settles, so its events never follow agent_end.
    dispatcher.ctx.runScope?.track(settled);
  }

  private async runNestedCall(call: PendingToolCall, dispatcher: Dispatcher, cancel: AbortSignal): Promise<void> {
    const { ctx, registry } = dispatcher;
    const signal = AbortSignal.any([ctx.signal, cancel]);
    const toolCallId = `${ctx.toolCallId}#${++dispatcher.nextNestedIndex}`;
    const itemId = `tool:${toolCallId}`;
    let release: () => void;
    try {
      release = await this.gate.acquire(
        call.reader ? call.reader.operation !== "export" : registry.get(call.name)?.supportParallel === true,
        signal,
      );
    } catch {
      this.post({ type: "tool_result", id: call.id, ok: false, error: `${call.name} failed: aborted` });
      return;
    }
    const startedAt = Date.now();
    if (call.reader) {
      const exportCall = call.reader.operation === "export";
      const input = { ref: call.reader.ref, path: call.reader.path };
      const toolName = "result_export";
      if (exportCall) ctx.emitNestedToolEvent?.({ type: "tool_start", itemId, toolCallId, toolName, input });
      const reportExport = (output: string, isError: boolean) => {
        ctx.emitNestedToolEvent?.({ type: "tool_end", itemId, toolCallId, toolName, output, isError });
        this.nestedCalls.push({
          toolCallId,
          parentToolCallId: ctx.toolCallId,
          toolName,
          input,
          output,
          isError,
          startedAt,
          durationMs: Date.now() - startedAt,
        });
      };
      try {
        const { operation, ref, pointer, cursor, path } = call.reader;
        const store = dispatcher.outputStore?.results;
        if (!store || !dispatcher.canReadResult || !this.isCurrent("read_result"))
          throw new Error("result_unavailable");
        const sessionId = resultSession(ctx, ref, dispatcher.readableResults);
        let response: unknown;
        if (operation === "export") {
          if (!path || !dispatcher.canExport || !(this.isCurrent("write") || this.isCurrent("apply_patch")))
            throw new Error("export_failed: write unavailable");
          const target = resolve(this.cwd, path);
          const approval = await requestToolApprovalOutcome(
            dispatcher.host,
            {
              permission: "write",
              toolName: "write",
              description: `Export retained result to ${target}`,
              details: { file_path: target },
            },
            { signal },
          );
          if (approval.decision === "reject") throw new Error(resolveRejectedApproval(approval, ctx).output);
          await store.exportTo(sessionId, ref, this.cwd, path, signal);
          response = { path };
          reportExport(`Saved result to ${path}`, false);
        } else {
          response = await store.page(
            sessionId,
            ref,
            { pointer, cursor, items: operation === "items", byteMode: operation === "chunks" },
            signal,
          );
        }
        this.post({ type: "tool_result", id: call.id, ok: true, value: JSON.stringify(response) });
      } catch (error) {
        if (exportCall) reportExport(error instanceof Error ? error.message : String(error), true);
        this.post({
          type: "tool_result",
          id: call.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        release();
      }
      return;
    }
    try {
      if (!this.isCurrent(call.name) || registry.get(call.name) !== this.initialRegistry.get(call.name)) {
        let error = `Unknown tool "${call.name}"`;
        if (this.initialRegistry.has(call.name)) error = `Tool ${call.name} is no longer available in this cell`;
        this.post({
          type: "tool_result",
          id: call.id,
          ok: false,
          error,
        });
        return;
      }
      if (call.returnReader && !dispatcher.canReadResult) {
        this.post({ type: "tool_result", id: call.id, ok: false, error: "read_result unavailable" });
        return;
      }
      ctx.emitNestedToolEvent?.({ type: "tool_start", itemId, toolCallId, toolName: call.name, input: call.input });
      let result = await executeTool(
        registry,
        { type: "tool_call", id: toolCallId, name: call.name, input: call.input as Record<string, unknown> },
        {
          toolCallId,
          sessionId: ctx.sessionId,
          signal,
          ...(call.moduleSource && call.name === "read" ? { [RAW_TEXT_READ]: MAX_GUEST_TOOL_OUTPUT_BYTES } : {}),
          // Rejected approvals end the whole turn, exactly as for a direct call.
          abort: ctx.abort,
          onUpdate: (partialResult) => {
            if (call.moduleSource) return;
            ctx.emitNestedToolEvent?.({ type: "tool_update", itemId, toolCallId, toolName: call.name, partialResult });
          },
        },
        {
          outputStore: call.moduleSource ? undefined : dispatcher.outputStore,
          maxOutputBytes: MAX_GUEST_TOOL_OUTPUT_BYTES,
          returnReader: call.returnReader,
          historyLimit: call.moduleSource ? undefined : MAX_PERSISTED_NESTED_OUTPUT_CHARS,
        },
      );
      let guestOutput = result.output;
      const retained = result.metadata?.retainedResult;
      if (retained) {
        const parsed = RetainedResultSchema.safeParse(retained);
        if (parsed.success) {
          dispatcher.readableResults?.add(parsed.data.ref);
          if (call.returnReader) guestOutput = parsed.data.ref;
        }
      }
      if (call.moduleSource) {
        // Only the worker needs the source. Do not persist/spill it or forward tool-specific
        // metadata, render blocks, or images that could also contain a copy.
        let error: string | undefined;
        if (result.metadata?.error) error = result.output;
        else if (result.metadata?.truncated)
          error = `Module source exceeds the ${MAX_GUEST_TOOL_OUTPUT_BYTES} byte limit`;
        else if (!(RAW_TEXT_READ in result)) error = "read did not return complete module source";
        if (error === undefined) {
          result = { output: `Read module (${Buffer.byteLength(guestOutput)} bytes)` };
        } else {
          guestOutput = error;
          result = { output: "Module read failed", metadata: { error: true } };
        }
      }
      const isError = !!result.metadata?.error;
      if (!isError && result.outputImages) this.forwardNestedImages(result.outputImages, call.name, toolCallId);
      const history = await capNestedOutputForHistory(result.output, result.metadata, dispatcher.outputStore);
      let metadata = result.metadata;
      if (history.fullOutputPath) metadata = { ...result.metadata, fullOutputPath: history.fullOutputPath };
      // Live clients get the same capped copy as history so a large script result never floods the UI.
      ctx.emitNestedToolEvent?.({
        type: "tool_end",
        itemId,
        toolCallId,
        toolName: call.name,
        output: history.output,
        outputImages: result.outputImages,
        isError,
        render: result.render,
        metadata,
      });
      this.nestedCalls.push({
        toolCallId,
        parentToolCallId: ctx.toolCallId,
        toolName: call.name,
        input: call.input,
        ...history,
        ...(result.metadata ? { metadata: result.metadata } : {}),
        isError,
        startedAt,
        durationMs: Date.now() - startedAt,
      });
      if (isError) {
        this.post({ type: "tool_result", id: call.id, ok: false, error: `${call.name} failed: ${guestOutput}` });
      } else {
        this.post({ type: "tool_result", id: call.id, ok: true, value: guestOutput });
      }
    } finally {
      release();
    }
  }
}

/**
 * Caps a nested output for history. The complete text stays retrievable: an executor spill path is reused,
 * otherwise the output is saved through the output store. Saving is best-effort, like the executor's spill.
 */
async function capNestedOutputForHistory(
  output: string,
  metadata: Record<string, unknown> | undefined,
  outputStore: ToolOutputFileStore | undefined,
): Promise<{ output: string; fullOutputPath?: string }> {
  if (output.length <= MAX_PERSISTED_NESTED_OUTPUT_CHARS) return { output };
  const retained = RetainedResultSchema.safeParse(metadata?.retainedResult);
  if (retained.success)
    return { output: `${output.slice(0, 4096)}\n…[result ${retained.data.ref}; inspect with read_result]` };
  let fullOutputPath = typeof metadata?.fullOutputPath === "string" ? metadata.fullOutputPath : undefined;
  if (!fullOutputPath) {
    try {
      fullOutputPath = await outputStore?.save(output);
    } catch {
      // History keeps the capped copy; the script already received the complete output.
    }
  }
  const head = output.slice(0, MAX_PERSISTED_NESTED_OUTPUT_CHARS);
  if (fullOutputPath) {
    return { output: `${head}\n…[truncated for history; full output at: ${fullOutputPath}]`, fullOutputPath };
  }
  return { output: `${head}\n…[truncated for history]` };
}

function parseImageDataUrl(imageUrl: string): ImageBlock | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(imageUrl.trim());
  if (!match) return undefined;
  const mediaType = match[1].toLowerCase() as SupportedImageMediaType;
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.includes(mediaType)) return undefined;
  return { type: "image", source: { type: "base64", media_type: mediaType, data: match[2] } };
}

export interface CodeModeSessionOptions {
  /** Base for workspace module imports. Defaults to the host cwd for standalone sessions. */
  cwd?: string;
  /**
   * Shortest wait applied to `exec`/`exec_wait` before a running script is reported. A result arrives
   * only through another model turn, so a shorter requested yield costs a turn without saving one.
   */
  minYieldTimeMs?: number;
  /** Longest wait before reporting a still-running cell. Also the default interval for `exec_wait`. */
  maxWaitTimeMs?: number;
}

/**
 * Per-agent code mode state. Cells outlive a single `exec` call (they can yield and be resumed with
 * `exec_wait`), and `store()` values persist across cells for the agent's lifetime.
 */
export class CodeModeSession {
  /** Shared by nested calls of every cell and the agent's direct calls of nestable tools. */
  readonly gate = new ToolGate();
  private readonly cells = new Map<string, CodeModeCell>();
  private catalog?: ToolRegistry;
  readonly discoveredTools = new Set<string>();
  readableResults = new Set<string>();

  refreshCatalog(catalog: ToolRegistry): void {
    this.catalog = catalog;
  }

  observeToolResult(result: Pick<ToolResultMessage, "toolName" | "loadedTools" | "isError" | "metadata">): void {
    if (result.toolName === "tool_search" && !result.isError) {
      for (const tool of result.loadedTools ?? []) this.discoveredTools.add(tool.name);
    }
    const recordRef = (metadata?: Record<string, unknown>) => {
      const ref = metadata?.retainedResult;
      if (ref && typeof ref === "object" && "ref" in ref && typeof ref.ref === "string")
        this.readableResults.add(ref.ref);
    };
    recordRef(result.metadata);
    if (result.toolName !== "exec" && result.toolName !== "exec_wait") return;
    const history = result.metadata?.codeMode;
    if (history && typeof history === "object" && "nestedCalls" in history && Array.isArray(history.nestedCalls)) {
      for (const call of history.nestedCalls) recordRef(call?.metadata);
    }
  }

  observeAssistant(message: AssistantMessage): void {
    if (message.providerState?.provider !== "anthropic") return;
    for (const { block } of message.providerState.toolSearchBlocks) {
      if (block.type === "tool_search_tool_result" && block.content.type === "tool_search_tool_search_result") {
        for (const ref of block.content.tool_references) this.discoveredTools.add(ref.tool_name);
      }
    }
  }

  restoreToolHistory(messages: Iterable<Message>): void {
    this.discoveredTools.clear();
    this.readableResults = new Set();
    for (const message of messages) {
      if (message.role === "assistant") this.observeAssistant(message);
      if (message.role === "tool_result") this.observeToolResult(message);
    }
  }

  private readonly store = new Map<string, string>();
  private readonly minYieldTimeMs: number;
  private readonly maxWaitTimeMs: number;
  private readonly cwd: string;
  private nextCellId = 1;

  constructor(options: CodeModeSessionOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.minYieldTimeMs = options.minYieldTimeMs ?? MIN_YIELD_TIME_MS;
    this.maxWaitTimeMs = options.maxWaitTimeMs ?? DEFAULT_MAX_WAIT_TIME_MS;
  }

  async exec(
    code: string,
    tools: CodeModeToolBinding[],
    driver: CodeModeDriver,
    requestedYieldTimeMs: number | undefined,
  ): Promise<CodeModeCellSnapshot> {
    this.evictIdleCells();
    const catalog = this.catalog;
    const cell = new CodeModeCell(
      String(this.nextCellId++),
      code,
      tools,
      this.cwd,
      this.store,
      this.gate,
      driver.registry,
      (name) => !catalog || (catalog.has(name) && catalog.get(name) === this.catalog?.get(name)),
    );
    this.cells.set(cell.id, cell);
    return this.driveCell(cell, driver, requestedYieldTimeMs ?? this.minYieldTimeMs);
  }

  /** Resumes a yielded cell. Returns undefined for unknown or already-closed cell ids. */
  async wait(
    cellId: string,
    driver: CodeModeDriver,
    options: { yieldTimeMs: number | undefined; terminate: boolean },
  ): Promise<CodeModeCellSnapshot | undefined> {
    const cell = this.cells.get(cellId);
    if (!cell) return undefined;
    if (cell.isAwaited) throw new Error(`exec cell ${cellId} is already being awaited by another call`);
    if (options.terminate) cell.terminate();
    return this.driveCell(cell, driver, options.yieldTimeMs ?? this.maxWaitTimeMs);
  }

  /** Terminates every live cell (agent disposal). */
  dispose(): void {
    for (const cell of this.cells.values()) cell.terminate();
    this.cells.clear();
  }

  private async driveCell(
    cell: CodeModeCell,
    driver: CodeModeDriver,
    requested: number,
  ): Promise<CodeModeCellSnapshot> {
    const yieldTimeMs = Math.min(this.maxWaitTimeMs, Math.max(this.minYieldTimeMs, requested));
    const snapshot = await cell.drive(driver, yieldTimeMs, this.maxWaitTimeMs);
    if (snapshot.status !== "running") this.cells.delete(cell.id);
    return snapshot;
  }

  private evictIdleCells(): void {
    const idle = [...this.cells.values()]
      .filter((cell) => !cell.isAwaited)
      .sort((left, right) => left.lastDrivenAt - right.lastDrivenAt);
    while (this.cells.size >= MAX_LIVE_CELLS && idle.length > 0) {
      const cell = idle.shift()!;
      cell.terminate();
      this.cells.delete(cell.id);
    }
  }
}
