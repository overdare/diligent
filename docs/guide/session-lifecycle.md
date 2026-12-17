# Session lifecycle

This guide describes the current runtime-owned session/thread lifecycle in Diligent.

[Goal mode](goals.md) adds explicit-request persistent objectives and automatic continuation
to root sessions. Its state ledger is separate from conversation entries.

## Core model

Sessions are project-local and persist under `.diligent/sessions/` as append-only JSONL.

- First line: session header (`type: "session"`, `version`, `id`, `cwd`, optional `parentSession` and child metadata)
- Remaining lines: ordered session entries

In protocol/client surfaces, session IDs are exposed as thread IDs.

## What is persisted

Current persisted entry families include:

- message entries (user/assistant/tool_result)
- model changes (`model_change`)
- mode changes (`mode_change`)
- effort changes (`effort_change`)
- compaction entries (`compaction`)
- optional thread naming (`session_info`)

Runtime can reconstruct multiple views from the same file:

- **context view** for future model calls
- **transcript/snapshot view** for UI rendering

Runtime message entries may be marked `visibility: "internal"` with an opaque `source`. Internal
messages stay replayable in provider context and in the append-only parent chain without becoming
user messages or visible message counts. Most are excluded from transcripts, snapshots, and
previews. A trusted runtime hook may attach validated presentation metadata; runtime then exposes a
structured context notice in both live events and `thread/read` while keeping the injected model
message internal. Older untagged reminder messages remain visible because only explicit entry
metadata controls visibility.

### Assistant message timing

Assistant messages produced by the agent loop carry an optional `timing` object, and `usage` carries
optional `reasoningTokens` when the provider reports them. Both reach the session JSONL and
`thread/read` with no extra writer; messages persisted before these fields existed load unchanged.
All durations are milliseconds from `requestStartedAt`, the epoch time the successful attempt's
request was sent (the local stream start when the provider does not report it):

- `firstEventMs`: first server event of any kind, such as Responses `response.created`. Network
  plus queueing; it arrives before prefill.
- `firstTokenMs`: first event showing generation started, including reasoning that stays hidden or
  encrypted until its item ends. For Responses this is the first output item, content part, or delta.
  Use it as time to first token; `(totalMs - firstTokenMs) / outputTokens` approximates time per
  output token.
- `firstOutputMs`: first output Diligent could surface: thinking, text, a tool call, or a content
  block. A tool-call-only response records it at the tool call start.
- `totalMs`: until the provider's terminal event.
- `attempts` and `retryDelayMs`: present only after a retry.
- `transport` (`websocket` or `http_sse`), `connectionReused`, `chained` (only new input was sent on
  top of a connection-local previous response), `requestBytes`, and `inputItems` describe the
  request actually sent.
- `effort` and `fastMode`: the reasoning effort and fast mode requested from a model that supports them.

Providers report what they can: ChatGPT (WebSocket and HTTP/SSE) and OpenAI Responses report the
exchange fields (OpenAI Responses omits `requestBytes` because its SDK serializes the request),
while other providers record `requestStartedAt`, `firstOutputMs`, and `totalMs` from the agent
loop. With OpenTelemetry export enabled, the ChatGPT `diligent.exchange` span mirrors
these as `diligent.first_event_ms`, `diligent.first_token_ms`, `diligent.first_output_ms`,
`diligent.transport`, `diligent.connection_reused`, `diligent.chained`, `diligent.request_bytes`,
`diligent.input_items`, `diligent.reasoning_effort`, `diligent.service_tier`, and
`llm.token_count.completion_details.reasoning`, next to the text-only `diligent.first_text_ms`.

## Starting and resuming threads

### `thread/start`

- Creates a new session file and returns `{ threadId }`
- Emits `thread/started`
- Sets the started thread as active in runtime
- Updates the requesting connection's `currentThreadId`

Defaults on start:

- `mode` defaults to `default` when omitted
- `cwd` and `mode` can be injected from connection defaults
- model and effort reuse the cwd's loaded runtime selection when available, otherwise configured defaults
- starting a thread never scans saved conversations to discover defaults; resuming a thread restores its own persisted settings

### `thread/resume`

Params must include either:

- `threadId`, or
- `mostRecent: true`

Behavior:

1. If target thread is already loaded in memory, runtime reuses it.
2. Otherwise runtime searches known cwd session directories, loads the session, and reconstructs state.
3. On success, emits `thread/resumed` with `restoredMessages` and returns `{ found: true, threadId }`.
4. On miss, returns `{ found: false }`.

Resume is a runtime operation (not frontend-local reconstruction). It returns no history;
clients display history through `thread/history` (see below) and use resume only to make
the runtime ready for new turns.

Reusing an idle in-memory thread first reconciles it from disk, so its settings and entry count
match the history clients may already be displaying. Concurrent resumes of the same thread ID
share one in-flight restoration, so orphan repair runs once. Thread-scoped requests for a
thread under restoration wait for it instead of loading a second runtime.

A thread has at most one live runtime per server. Resume by ID, `mostRecent`, and implicit loads
from thread-scoped requests (`turn/start`, `thread/read`) all go through one load per thread ID and
never replace a loaded runtime, even while it runs a turn. `mostRecent` first resolves the session
ID from disk without loading anything, then resumes that ID. A `turn/start` that reaches a running
thread is rejected with "A turn is already running for this thread"; send mid-turn input with
`turn/steer`. The session manager also refuses a second concurrent run, so no host path can run two
agent loops that append to one session file. Each admitted turn is logged as `turn.admitted` with
the thread ID, turn ID, and process ID. Two processes that open one sessions directory (for example
on a network share) are not coordinated: run one server per sessions directory.

A resume (or start) sets the connection's implicit current thread only when no newer
`thread/start` or `thread/resume` from that connection has begun in the meantime. A slow
restoration therefore cannot take over a conversation the user has since opened.

The persistence lookup resolves an explicit ID to `<sessionId>.jsonl` directly,
rather than searching unrelated transcripts for the target. The ID must be safe and
match the file header. Missing, corrupt, or unsupported JSONL targets are not found.
No unrelated history is read to choose resume defaults. `mostRecent` explicitly lists
sessions by persisted modification time and excludes child sessions.

An append that lands past a stale end of file (seen on network shares) leaves a run of NUL bytes
before an intact line. Readers (full reads, listing, previews, history pages, and the debug viewer)
skip that leading padding and parse the line after it, and a full read logs
`session.nul_padding_recovered` with the affected line numbers. Any other malformed line still fails
the read; readers never repair the file.

Assistant messages persist the model as `{ provider, modelId }`; readers resolve the rest from the
model catalog. Older sessions that stored the full model card or a model ID string stay readable.

On resume, runtime also repairs orphaned assistant tool calls by appending synthetic `[Cancelled]` tool results when needed.

## Active thread resolution and implicit threadId

For thread-scoped methods (`turn/start`, `turn/interrupt`, `turn/steer`, `thread/read`, `thread/compact/start`, etc.), if `threadId` is omitted:

1. request default uses connection `currentThreadId`
2. runtime fallback uses server `activeThreadId`

If neither exists, runtime returns `No active thread`.

## Listing threads

`thread/list` accepts `{ limit?, includeChildren?, cursor? }` and returns
`{ data: SessionSummary[], nextCursor? }`.

`SessionSummary` fields:

- `id` (session/thread ID)
- `path`
- `cwd`
- `name?`
- `created`
- `modified` (session file modification time)
- `messageCount?` (`0` for a header-only file; otherwise omitted)
- `firstUserMessage?`
- `parentSession?`

Notes:

- child sessions are excluded unless `includeChildren: true`
- runtime default limit is 20 files per page; protocol schema caps `limit` at 500
- pages are discovery batches in file-name order, not a global newest-first slice; a page
  may be empty and still carry `nextCursor`
- clients merge batches by ID and sort by `modified` descending, with ID as the tie-breaker
- cursors are opaque; an invalid cursor fails with `Invalid session list cursor.`

Listing reads only each file's header and the leading records needed for a preview, with
bounded concurrency, and takes `modified` from file metadata instead of reading the tail.
It does not create an index or retain summary caches. Unreadable files are skipped.
All clients share this runtime path. The non-interactive CLI `--list` still reads full files and prints message counts.

Web loads the sidebar in the background, independently of provider readiness,
the composer, and explicitly selected conversations. Each batch appears as it arrives
while a loading indicator remains until the last page. Loading and failure states
stay in the sidebar; a failed refresh retains the previous list. Background listing
has no fixed RPC deadline, but disconnect still rejects it. Other RPC deadlines are
unchanged. Older refresh responses cannot overwrite newer ones.

At startup, Web reuses the completed list for automatic recent-session selection.
It restores only while the user has not begun interacting or navigated elsewhere;
late results cannot replace a new draft. Opening an explicit thread ID does not wait
for this list. TUI startup and explicit-ID resume also avoid unrelated history reads;
session pickers open with the first batch and add later batches while they are shown.

There is no storage migration or cache invalidation.

## Reading thread history

`thread/history` accepts `{ threadId, cursor?, limit? }` and returns
`{ cwd, items, nextCursor? }`.

- the first page holds the most recent history; each `nextCursor` page goes further back
- items within a page are chronological
- a page follows the active parent chain backwards for up to `limit` records (default 50,
  maximum 100) and stops early after about 1 MB; a single record larger than that still
  forms a page
- image blobs are materialized only for records on the returned page
- a cursor is bound to the session file it came from; a replaced or rewritten file fails
  with an error rather than returning mismatched history
- a loaded thread that has not persisted a turn yet returns `items: []`
- reading history never restores the runtime, repairs orphaned tool calls, or writes to the file

A tool call and its result may land on different pages. Clients merge pages by item ID,
keeping the older page's input and render data and the newer page's output and timing.

Opening a conversation shows the first page immediately and then calls `thread/resume` in
the background. Sending stays disabled until resume completes; a failed resume is shown with
a retry, and the visible history remains. Web runs that resume without an RPC deadline and
offers "Load earlier history" at the top of the transcript. TUI prints the first page, and
`/older` appends the next earlier page to scrollback after a loading notice;
pages already printed are never rewritten. Late history or resume results are discarded if
the user has navigated elsewhere.

## Reading thread state

`thread/read` accepts `{ threadId?, includeItems? }` and returns a runtime-built snapshot:

- `cwd`
- `items`
- `hasFollowUp`
- `entryCount`
- `isRunning`
- `currentEffort`
- `currentModel?`
- `totalCost?`

Important behavior:

- if thread is idle, runtime can reconcile memory from disk before producing the snapshot
- `includeItems: false` returns metadata from the loaded runtime with `items: []`, skipping
  reconciliation and transcript building; `totalCost` is omitted in this mode
- cost is omitted for entries whose model is no longer in the model catalog, so sessions using
  retired models stay readable
- `items` are built from transcript entries (`userMessage`, `agentMessage`, `toolCall`, `compaction`, `error`)
- live collaboration status can be overlaid onto persisted snapshot items
- a failed turn persists a raw `error` session entry on the parent chain; `thread/read` returns it as an
  `error` item at the same transcript position with runtime presentation derived on read, using the
  provider recorded on that path. Web and TUI render it as a timestamped transcript row and offer its
  recovery action only when it is the trailing item of an idle thread

## Turn lifecycle hooks into thread lifecycle

`turn/start` drives thread busy/idle transitions:

1. runtime marks thread busy and emits `thread/status/changed` (`busy`)
2. emits `turn/started`
3. runs turn
4. emits `turn/completed` or `turn/interrupted`
5. emits `thread/status/changed` (`idle`)

Related operations:

- `turn/interrupt`: aborts only when a turn is currently running
- `turn/steer`: queues steering in session manager for a subsequent run boundary

Web Stop and TUI Ctrl+C retain the automatic restart policy: when a pending steer exists,
the client starts a new turn with the first pending steer's text and image attachments after
`turn/interrupted`. With no pending steer, the turn simply stops. The client keeps the full
`PendingSteer` through interruption, including attachments returned by `thread/read`, and
resubmits them as `local_image` content blocks. This does not submit the Web composer's unsent
draft or require an extra Send action. A rejected interruption does not trigger a restart.
`turn/interrupt` retires the active turn and emits `turn/interrupted` and idle before replying;
it does not wait for provider, tool, or lifecycle-hook cleanup. Late events and completion from
the retired turn are suppressed. Session cleanup remains serialized before the next execution
so its writes cannot race with a replacement turn. A replacement waiting for that cleanup is
itself interruptible. Compaction and deletion remain unavailable until session execution has settled.
An already-idle response refreshes the Web thread instead of waiting for another notification.

## Lifecycle hook modes

Diligent has two hook tiers. The shell/plugin hooks below are coarse external lifecycle hooks and
may perform asynchronous I/O. Separately, trusted bundled product code can register synchronous
`AgentLoopHook` factories through `BundledToolProvider`. Runtime creates fresh hook instances per
main or child Agent; these hooks can observe sampling-loop phases and return structured internal
user-context injections, but cannot run tools, mutate Agent history directly, or cross the client
protocol. A throwing loop hook is logged and disabled for that Agent without failing the turn.
The built-in main-Agent plan reminder is enabled by default with a six-turn cadence. Set
`planReminderIntervalTurns` to `0` to disable it or to another non-negative integer to tune the
cadence. The built-in main-Agent memory reminder uses the same mechanism and is off by default: set
`memory.nudgeInterval` to a positive integer to remind the model to record durable project memory with
`update_memory` after that many agent turns without a successful `update_memory` call. It never fires only
because the context was compacted, and `memory.enabled: false` turns it off.

Built-in reminders use the same runtime hook. The hook counts agent turns, resets the cadence,
and wraps reminder text in `<system-reminder>`. Each reminder policy supplies its own text,
what counts as progress, and any immediate trigger. For example, compaction can trigger
the plan reminder immediately, but only when the plan has unfinished steps.

The plan reminder lists the remaining steps only; it does not quote the user's request. A given
remaining-plan state is injected once per user prompt, because the earlier reminder is still in
context. It is injected again when the plan changes, on a new prompt, after a restore, or after
compaction. An identical `plan` update does not re-arm it.

Shell and plugin lifecycle hooks support two execution modes. The mode controls scheduling, not the meaning of a hook's
return value:

- `mode: "sync"` (default): runtime waits for the hook execution before continuing. A synchronous shell hook has a
  default timeout of 10 seconds unless `timeout` is set.
- `mode: "async"`: runtime starts the hook and immediately continues without waiting for its output.

Current hook events:

- `UserPromptSubmit`: runs after the user submits a prompt and before the agent turn starts. Synchronous hook results
  may block that prompt or add `additionalContext`; asynchronous results are ignored.
- `Stop`: runs after a successful completion or user interruption as an external lifecycle notification, but not after
  an unexpected turn error. Synchronous Stop handlers settle before `turn/completed` or `turn/interrupted` is emitted.
  Runtime isolates and ignores all Stop outputs and errors. They never add model context, accept or reject an answer,
  or trigger another model run.

## Looking up and correcting project memory

The agent gets a bounded snapshot of `MEMORY.md` at the start of a session, not the bodies of matching
notes. Saving or deleting a note updates the files immediately. `search_memory` and `memory/list` read
the current files. The initial index stays fixed so memory writes do not disrupt prompt caching.
Deleting a note does not erase its description from an existing snapshot or earlier messages.
Start a new session to load the latest index.
If `MEMORY.md` is unreadable or a symbolic link, the session starts without the index and logs a warning.
You can still look up valid notes. Repair the index before saving, deleting, or migrating notes.

To keep important entries visible as the index grows, set startup priorities in `config.jsonc`:

```json
{
  "memory": {
    "maxItems": 20,
    "injectionBudget": 1000,
    "startup": {
      "priorityIds": ["project-brief", "current-plan"],
      "priorityPrefixes": ["preference.", "handoff."]
    }
  }
}
```

Exact IDs come first, then matching prefixes, then the rest of the index. IDs are case-sensitive.
Within each group the original line order wins. The first link for each ID is used. Lines too large to
fit are skipped, not clipped. This only affects the session snapshot; the file and full search stay intact.
`maxItems` counts index lines and `injectionBudget` estimates tokens at four characters each.
Without priorities, sessions use the leading lines as before. Set both arrays to `[]` to clear inherited
priorities. Project settings override user settings, which override host defaults.

Set `memory.enabled` to `false` to disable the agent's index, memory tools and recording reminders. You can
still manage saved notes explicitly through `memory/list` and `memory/update`. This setting does not restrict
ordinary filesystem access. Plan mode allows lookup but does not offer the write tool or prompt for writes.

For a request that depends on past decisions, the agent can follow a link or use `search_memory` to find a
note outside the visible index. Self-contained tasks need no lookup. There is no background model.

`search_memory` matches whole words and ranks exact IDs and titles first. Use `id_prefix` for partial IDs.
Each page shows up to 20 previews. Continue with the indicated `offset` and the same filters. Before
revising a note, read it by ID alone. This preserves Markdown whitespace. If the tool
reports truncation, read the original file. Do not rewrite a note from a search preview.

Keep one topic per note. For example, a review note might specify English for both the default language
and public reviews. To change only the default, keep the public exception in the full revised body:

```json
{
  "action": "upsert",
  "id": "review-style",
  "type": "feedback",
  "description": "Review language defaults and exceptions",
  "content": "Default: French.\nPublic reviews: English."
}
```

Use the same ID for a correction. `upsert` replaces the whole body, not individual words. Give new notes
a one-line `description` for the index. Omit it on edits to keep the existing description. If neither is
available, the first meaningful line of the body supplies the summary.

Unrecognized files and symbolic links are not memory entries
and cannot be overwritten or deleted with the memory tool. Use `delete` only to forget the whole note.
A one-time exception should not change the standing rule. Check the tool result to confirm a save.

## Manual compaction

`thread/compact/start` is explicit user-triggered compaction.

- rejected while a turn is running
- marks the thread busy before the request and always returns it to idle afterward
- an adopted result emits `thread/compaction/started` followed by `thread/compacted`
- an ineligible or nonshrinking `compacted: false` result emits neither compaction notification
- busy and idle are emitted through `thread/status/changed` and bracket either result

Manual and automatic compaction use the same 50,000-estimated-token candidate minimum. A manual request below that
minimum completes with `compacted: false`; it does not force a summary or persist a compaction entry. An eligible
local or provider-native result is adopted only when effective provider context shrinks. Rejection preserves the
original messages and provider-native context state.

Confirmed provider context overflow is the only minimum bypass. Runtime permits one bounded attempt, still requires
effective shrinkage, and otherwise resurfaces the original overflow without a compaction or provider retry loop.

On failure, runtime emits `error` and still restores idle status.

## Deleting threads

`thread/delete`:

- rejects deletion of currently running in-memory thread
- removes session file from disk (across known cwd session roots)
- removes in-memory runtime state for that thread
- clears active thread when deleting the active one
- returns `{ deleted: boolean }`

## Subscription and notification fanout

Thread lifecycle notifications are runtime-owned and shared by all clients.

- `thread/subscribe` registers a connection-level subscription to a thread
- `thread/unsubscribe` removes that subscription
- when subscribers exist, thread-scoped notifications fan out to subscribers
- if no subscriber exists, notifications fall back to broadcast

This keeps Web/TUI/Desktop aligned on the same thread state machine.

## Key code paths

- `packages/runtime/src/app-server/server.ts`
- `packages/runtime/src/app-server/thread-handlers.ts`
- `packages/runtime/src/app-server/thread-read-builder.ts`
- `packages/runtime/src/app-server/session-handlers.ts`
- `packages/runtime/src/session/manager.ts`
- `packages/runtime/src/session/history.ts`
- `packages/runtime/src/session/persistence.ts`
- `packages/runtime/src/client/history-pages.ts`
- `packages/runtime/src/session/types.ts`
- `packages/protocol/src/methods.ts`
- `packages/protocol/src/client-requests.ts`
- `packages/protocol/src/server-notifications.ts`
- `packages/protocol/src/data-model.ts`
- `packages/e2e/app-server/protocol-lifecycle.test.ts`
- `packages/e2e/app-server/session-resume.test.ts`
- `packages/e2e/app-server/session-history.test.ts`
