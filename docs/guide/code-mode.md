# Code mode

Code mode lets the model orchestrate tool calls by writing a JavaScript program instead of issuing one tool call per model turn. It follows the shape of Codex Code Mode: an `exec` tool runs a script that calls the other tools as async functions, and a wait tool resumes long-running scripts.

## Configure it

Code mode defaults to `on` for root and child agents on every provider. To override it, use the file-only `tools.codeMode` setting in the global `~/.diligent/config.jsonc` (`~/.<namespace>/config.jsonc` when a custom storage namespace is configured). The config loader honors `tools` only from the global layer and ignores project-level `tools` overrides.

```jsonc
{
  "tools": {
    "codeMode": "on" // "off" | "on" (default) | "only"
  }
}
```

| Value | Model-visible tools |
|---|---|
| `off` | Unchanged. |
| `on` (default) | Every direct tool, plus `exec` and `exec_wait`. The model can choose either path; tool schemas are still sent. |
| `only` | `exec`, `exec_wait`, and the direct-only tools. Nested tools are hidden from the tool list; their descriptions and TypeScript declarations move into the `exec` description. |

After a config reload (`config/reload`, e.g. Web/TUI `/reload`) or server restart, new threads use the new value. A thread whose agent is already loaded keeps its tool list until the agent is rebuilt (server restart) or its tools refresh on a model or fast-mode change. Existing explicit `off` and `only` settings override the default and survive tool-settings writes from Web/TUI; the default `on` value is omitted when normalizing the stored config.

Direct-only tools never become nested: tools flagged `codeModeDirect` in `packages/runtime/src/tools/tool-metadata.ts` (`plan`, `request_user_input`, `skill`, `read_image`, goal tools, collab tools) and provider-native tools (`modelExposure`). Their results drive client UI, user interaction, or image content that cannot cross the JSON-only guest bridge.

The `exec` description lists the direct-only tools and tells the model to call them directly. In `on` mode, `ALL_TOOLS` identifies which tools are callable inside `exec`; a tool's presence in the direct tool list does not imply it is nested-callable.

After a successful tool search, the next cell includes the newly discovered nested-eligible tools. A running cell does not acquire new names. A disabled or replaced tool cannot run through an old cell binding.

Use direct `bash` with `yield_time_ms` and direct `bash_wait` for shell processes that must outlive a turn.
For a private foreground terminal, call `bash` directly with `interactive: true` and omit `yield_time_ms`.
This works in `only` mode with a PTY backend and a client that supports private input. Nested `tools.bash` remains
for ordinary foreground commands. It rejects `tty`, `interactive`, and `yield_time_ms`.

Sub-agents spawned by collab tools apply the same `codeMode` to their own tool list. Each child has its own `CodeModeSession` (cells and `store`), kept across that child's turns and not shared with the parent. Children inherit the parent's direct tool list and wrap it themselves, so `exec`/`exec_wait` are never passed down.

## `exec`

The description first tells the model to keep a sequence of dependent steps in one script. Each `exec` result costs a model turn, so a script that checks each tool result in JavaScript and continues (parse, branch, retry, stop) replaces one turn per call. It returns to the model only when a result is unexpected or needs judgment. Stepping one call per `exec` is reserved for exploration where the next call cannot be chosen before seeing the result. Without this guidance, models tend to wrap a single call-then-check pair in each `exec` and to keep helper source in `store` rebuilt with `eval(load(...))`, so the description names both patterns.

Input (JSON function tool on every provider):

| Field | Meaning |
|---|---|
| `code` | Raw JavaScript, run as the body of an async function (top-level `await` works). |
| `yield_time_ms` | Longest wait before reporting a running script. Defaults to the 30-second floor; explicit values are clamped between the floor and the session maximum (two minutes by default). |
| `max_output_tokens` | Output budget (≈4 bytes/token, head+tail truncation). Default 10000. |

Guest globals:

- `tools.<name>(args)`: calls a nested tool; resolves to its text output, rejects with an `Error` when the tool result is an error. Names outside `[A-Za-z0-9_$]` become `_`. Outputs are text; `JSON.parse` only works on tools that return JSON.
- `text(value)`, `image(dataUrl | { image_url })`: append output items.
- `store(key, value)` / `load(key)`: JSON values kept for the agent's lifetime, across `exec` calls.
- `await importModule("./helpers.js")`: load a workspace JavaScript ES module and return its exports. Use `store`/`load` for JSON data within a session; put functions you want to edit or reuse across sessions in a file.
- `exit()`, `yield_control()`, `setTimeout`, `clearTimeout`, `ALL_TOOLS`. Use `yield_control()` to report progress before the wait floor.
- A non-`undefined` top-level `return` value is appended like `text(value)` (Diligent addition).

There is no `console`, `require`, native `import()` in the script, `process`, `Bun`, `fetch`, or direct file system. Module source and other I/O go through the session's tools.

The result's first line is the status: `Script completed`, `Script failed` (followed by `Script error:` and the error with `exec.js:<line>` frames), `Script terminated`, or `Script running with cell ID <id>`.

`exec` returns as soon as the script finishes, calls `yield_control()`, or receives queued steering. Otherwise it waits 30 seconds by default before reporting a running cell. Both `exec` and `exec_wait` raise shorter explicit `yield_time_ms` values to this floor. Hosts can change the floor with `CodeModeSessionOptions.minYieldTimeMs`.

Images returned by nested tools (for example screenshots) are attached to the `exec`/`exec_wait` result that reports the call, in completion order, with a text line `[image N attached from <tool> (<toolCallId>)]` at that point of the output. A failed call attaches none. One result attaches at most 8 nested images (`MAX_FORWARDED_NESTED_IMAGES`) and 16 MiB of base64 data; further images are counted in a final line, and the tool's text output still names any saved file. Images never cross into the guest script, and `read_image` stays direct-only.

Guest syntax errors report `exec.js:<line>:<column>`, the failing line with the previous one, and a caret. JavaScriptCore only reports the line, so the worker re-parses the source with `Bun.Transpiler` to recover the column and a parser message (it falls back to the engine line when the transpiler accepts the source). For unterminated strings or an unexpected end of input, the error adds a hint to use template literals: raw line breaks inside `"..."`/`'...'` were the most common guest syntax error in practice (for example `bash` heredocs).

### Reusable helpers

For example, write `helpers/report.js` with the normal file tools:

```js
import { summarize } from "./summary.js";

export async function report(filePath) {
  text(summarize(await tools.read({ file_path: filePath })));
}
```

Then call it from any cell: `const { report } = await importModule("./helpers/report.js"); await report("/absolute/path.txt");`.
Give explicit paths, including the filename. Relative paths use forward slashes: `./` and `../` in `importModule` start at the session cwd, even inside a module. Use static imports and re-exports to resolve siblings from the importing file. Absolute paths work too. There is no package, URL, or Node built-in resolution. Each module has its own `import.meta.url` and shares the cell's `tools`, `text`, `store` and other globals. Each `importModule` call loads a fresh graph, so edits take effect without restarting the session.

Every file in the graph must be readable through the session's registered `read` tool and fit the 8 MiB nested result limit. Successful module reads report the path and byte count in tool events and history, not the source. A disabled or denied read, incomplete source, or module error fails the import; it never falls back to host filesystem access.

### Page through saved output

If a tool result was truncated and reports `Full output at: <path>`, use that absolute path with `read`. The original tool is not called again. Ordinary reads still return numbered lines; `page` returns a JSON envelope instead.

- `page: { format: "text" }` returns a UTF-8 string without breaking a character. This also works for one long line or for reading the exact spelling of a JSON number.
- `page: { format: "json", pointer: "/samples" }` selects a JSON value. Scalars fit inline or return a bounded preview. Arrays and objects return `{kind, children}` with each child's pointer and either its value or a preview and byte length. Use a narrower pointer or text mode when a single child is too large.
- Continue with the **same file, format, and pointer** and the returned `cursor` until `complete` is true. Cursors expire when the file changes or the runtime restarts. Start again if the file still exists. Paging does not extend the lifetime of a temporary file or recover data omitted by the producer.

Inside `exec`, the script receives the requested page, while nested history and live tool events record the path, page arguments and byte count, not another copy of the page. For example, to count records:

```js
let cursor, count = 0;
do {
  const page = JSON.parse(await tools.read({ file_path: path, page: { format: "json", pointer: "/samples", cursor } }));
  count += page.value.children.length;
  cursor = page.cursor;
} while (cursor);
return count;
```

## Output limits

| Output | Limit |
|---|---|
| Nested result handed to the script | 8 MiB (`MAX_GUEST_TOOL_OUTPUT_BYTES`). The model-facing 50 KB cap does not apply, so `JSON.parse(await tools.x())` sees the complete output. Larger results are truncated head+tail and the full text is saved through the output store. |
| `exec`/`exec_wait` result the model sees | `max_output_tokens`/`max_tokens` × 4 bytes, head+tail, full text saved through the output store. |
| Nested output in history and live `tool_end` events | 8000 characters. A longer output is saved through the output store (or the executor's spill file is reused); the record's `fullOutputPath` and a `full output at: <path>` marker point at the complete text. |

`max_output_tokens` on foreground `bash` limits its direct model-facing result. Inside `exec`, `tools.bash` accepts the same argument but the script receives the output up to the guest limit; set `max_output_tokens` on `exec` to limit what the model sees. The executor keeps the head and tail of truncated results and saves the full output through the output store; the bash render payload keeps the last 50 KB.

## `exec_wait`

Call `exec_wait` with just `cell_id` when you have nothing else to do. It returns on completion, failure, termination, `yield_control()`, or queued steering. If none occurs within two minutes (`CodeModeSessionOptions.maxWaitTimeMs`), it returns `Script running` with the same cell ID. Set a shorter `yield_time_ms` only to do other work before waiting again; the wait applies the same floor as `exec`, then caps the interval at the session maximum.

`max_tokens` budgets new output since the previous yield, not script runtime. `terminate: true` stops the cell instead of waiting. Finished cells are closed. Interrupting the turn or the active tool batch terminates a running cell. Ordinary user steering instead makes `exec` or `exec_wait` yield a still-running cell so the model can receive the message on its next turn. A later `exec_wait` can collect the result.

A yield detaches only the waiting call. The script keeps running, and its nested tool calls keep running in the background under the call that last waited on the cell, until the agent run (one user turn, `agent_start` to `agent_end`) ends. A yield does not wait for in-flight nested calls, so `yield_time_ms` is honored; their records reach the next `exec_wait` result. When a script finishes, unawaited nested calls are aborted.

The run owns this background work through `ToolContext.runScope` (core `ToolRunScope`): each nested call is tracked, and when the run ends it first stops accepting new calls (`runScope.closing`), then waits for in-flight ones, so no nested event follows `agent_end`. Calls the script requests after that are held until the next `exec_wait`, possibly in a later run. A sequence whose later steps must happen on time (stop, cleanup, capture) needs an `exec_wait` before the model ends its turn.

Hosts without `runScope` hold new nested calls for the next driver. On an early yield, any time remaining before the session maximum can be spent draining in-flight calls. At the maximum or on steering, a still-running cell returns without waiting for them. Once a cell completes or fails, its final result waits for aborted nested calls to settle so their records are not lost.

## Execution model

- Each `exec` call starts a cell: a Bun `Worker` whose source is `codeModeWorkerMain` (`packages/runtime/src/tools/code-mode/worker.ts`) serialized into a Blob URL, so single-file `bun build --compile` binaries need no extra entrypoint. The script runs in a `node:vm` context inside that worker.
- `node:vm` hides host globals but is **not a security boundary**; nested tool calls go through the normal approval and permission engine.
- Nested calls follow the agent loop's batching rule: tools with `supportParallel` may overlap; other tools run one at a time.
- The agent loop schedules each model batch through its own `ToolGate` (`packages/core/src/agent/tool-gate.ts`): parallel-safe calls overlap, other calls run alone, and calls are admitted in the model's order, so a batch like `read, read, edit, read` runs the two reads together, then the edit, then the last read.
- Background nested calls can overlap the model's direct calls, so both also share one reader/writer gate per `CodeModeSession` (the same `ToolGate` class). In `on` mode, `applyCodeMode` wraps each direct tool that is also nestable so it acquires the gate; `exec`, `exec_wait`, and direct-only tools never take it, so a wait cannot deadlock against its own cell. Waiters are admitted in arrival order, and an aborted waiter leaves the queue. Child agents have their own sessions and gates.
- A rejected approval aborts the run exactly as a direct call does. Aborting the run, or the call waiting on the cell, terminates the cell.
- `CodeModeSession` (one per `RuntimeAgent`) owns cells, the store, and the gate; it survives tool refreshes between turns. At most 8 live cells are kept; starting another terminates the least recently driven cell that no call is waiting on.
- The guest body starts after an `await` because Bun 1.3 crashes when a worker blocked inside `vm.runInContext` is terminated.

## Events, persistence, and rendering

- `ToolContext.emitNestedToolEvent` lets a tool emit `tool_start`/`tool_update`/`tool_end` for calls it runs. The core runner tags them with `parentToolCallId`, which `@diligent/protocol` carries on `AgentEvent` tool events and on `toolCall` thread items.
- Nested `tool_end` events are not persisted as `tool_result` messages and are never sent to the provider. The next `exec`/`exec_wait` result's `metadata.codeMode.nestedCalls` records them (outputs capped at 8000 characters, with `fullOutputPath` when longer). Each record names its `parentToolCallId`: the call it ran under, which for a background call is an earlier call than the carrying result. `thread/read` rebuilds them as `toolCall` items placed after their parent's item and earlier nested items; records without a parent (older sessions) stay with the carrying result.
- Web renders nested items indented under a left rule while their parent's group is the latest row; a background call that arrives after other rows is labelled `Script ·` instead. TUI prefixes nested results with a `│` gutter while the parent call is still running (they commit above its result); a background result that commits after the parent's result gets a `↳ script ·` marker instead.

## Known limits

- Polling the same cell with identical `exec_wait` arguments three times in a row trips the agent loop's doom-loop warning.
- `exec` is a JSON function tool on every provider; the Codex freeform (Lark grammar) wire format and its `// @exec:` pragma are not implemented.
- Background nested calls reach history only through a later `exec`/`exec_wait` result on that cell. If the model never waits on the cell again, they were shown live but are missing from `thread/read`.
- Holding a run open for in-flight background calls keeps the thread busy until they finish; a cell can still hold calls across runs when the model ends its turn without waiting.

## Key code paths

- `packages/runtime/src/tools/code-mode/` — worker, session, descriptions, tools
- `packages/runtime/src/app-server/factory.ts` — `applyCodeMode` in agent tool assembly
- `packages/core/src/tool/types.ts`, `packages/core/src/agent/tool.ts` — nested event and run scope contract
- `packages/core/src/agent/loop.ts` — run scope creation and settling before `agent_end`
- `packages/runtime/src/session/turn-stager.ts`, `packages/runtime/src/app-server/thread-read-builder.ts` — persistence and history
- `packages/e2e/app-server/code-mode.test.ts` — protocol-level behavior
