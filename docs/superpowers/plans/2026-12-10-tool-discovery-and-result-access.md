# Discoverable tools and reusable tool results

Implementation contract. For user-facing APIs see [code mode](../../guide/code-mode.md).

## Decision

A program must be able to call a tool that its agent just discovered. A person must be able to see real output without asking for it twice. A program must be able to process the complete public result without passing it through the model. These are separate contracts: fix discovery without waiting for result storage, and support result access even with code mode off.

Do not add output-path arguments to individual tools, raise the context limit, or introduce a second tool dispatcher. Do not return only a receipt when the caller asked to see content.

## 1. Build code-mode bindings when a cell starts

[Model tool assembly](../../../packages/runtime/src/tools/code-mode/tools.ts) currently partitions tools by exposure and binds only eager tools. [Client search](../../../packages/runtime/src/tools/tool-search/index.ts) returns the schemas it actually loaded; it does not rebuild the bindings. Other eager nested tools can still work in the same cell. This failure happens before there is any result to truncate.

At cell creation, bind `(eager names ∪ discovered names) ∩ current nested-eligible tools`. Produce the worker's `tools` property names, `ALL_TOOLS` entries, and host dispatch mapping from the same binding table. Assign eager names first and keep the existing first-wins rule for normalized identifier collisions. Never expose a dispatcher entry under a different tool's guest name.

Discovery records contain canonical tool names, not executable objects or credentials. Normalize successful client search pages and provider-hosted tool references into the same branch-local state. Only the delivered page counts; failed searches, empty pages, and unreturned matches add nothing. Carry the names across compaction and restore them from the active branch on resume. A new child agent starts with its own discovery state. If old history lacks structured discovery evidence, search again; do not infer names from assistant prose.

A cell sees a snapshot at start. A search that completes later affects the next cell, not an in-flight loop. On dispatch, intersect the snapshot with the current registry and permission policy: a disabled or replaced binding cannot invoke its old implementation, including after `exec_wait`. Require a fresh cell for a replaced tool. Keep ordinary argument validation, approval, cancellation, nested events and the existing shared scheduling gate; acquiring the gate twice would deadlock a serial tool. Code-mode `off` retains direct discovery. `on` and `only` keep their direct-exposure rules; provider-native and direct-only tools never become nested through search.

## 2. Separate public data from its presentation

The [executor](../../../packages/core/src/tool/executor.ts) caps model-facing text (default 50,000 bytes) and can save the complete text as a diagnostic. The [code-mode session](../../../packages/runtime/src/tools/code-mode/session.ts) gives guest programs a larger text budget (8 MiB). Neither a truncation warning nor a temporary filename is an interface for selecting a value from a previous result.

**One successful invocation produces one immutable public payload.** Its presentation may be smaller. A reference identifies the payload of that invocation, not a request to rerun it. Repeating a call could cost money, mutate state, or return different data. There is no implicit retry, including on an expired reference.

| Consumer | Small result | Large result |
|---|---|---|
| Direct model call | Today's inline output. | Actual bounded preview, location within the original, total bytes and a `resultRef`. |
| Existing `tools.name(args)` | Today's string, unchanged, up to the existing guest limit. | Preserve the truncation warning/string contract; include the reusable reference when retention succeeds. Never silently return an object instead of a string. |
| New `tools.name.result(args)` | Always return a result reader. | Same reader. No payload copy into the worker at return time. |
| Human inspecting a result | Show content immediately. | Show the preview immediately; offer further pages and download of the original. Expanding it does not add an agent message or spend model context. |

`tools.name.result(args)` is a return option on the existing binding, not a tool with arbitrary dispatch privileges. It calls the implementation once. `results.open(ref)` opens an **existing** invocation and makes no producer call. `read_result` offers the same bounded reads as a direct model tool when code mode is off. Export is optional and is never a prerequisite for inspection or computation.

### What counts as the original

The producer adapter declares one public payload: UTF-8 text, a JSON document, or bytes with a media type. For legacy tools the default is the full `ToolResult.output` string *before* executor truncation. A structured adapter may supply its public JSON value or a stream of bytes instead. Preserve supplied bytes verbatim; a JSON value without source bytes promises value equivalence, not original whitespace. Opaque private metadata, credentials, raw transport envelopes and tool-specific UI attachments are not automatically public payloads. A tool returning formatted text plus distinct structured data must label which data the reader opens; never parse a decorated transcript to reconstruct JSON.

Historical results are not retroactively upgraded: offer a legacy file only if it exists and can be authorized. Do not declare an old truncated preview complete. If the producer flags its own output as partial, expose that fact separately from preview truncation. Completeness means all public data delivered by the producer, not proof that an upstream system had nothing more.

### Read operations

| Operation | Contract |
|---|---|
| `read_result({ref, pointer?, cursor?})` | No selector: show the first page. A JSON Pointer selects a value; small scalars are returned whole. Large arrays/objects return complete children, their locations and a continuation, not chopped JSON presented as valid data. An oversized child is represented by its pointer and a bounded preview; the reader can descend further. Text pages end on UTF-8 character boundaries. Binary previews describe the type and size and offer byte ranges. |
| `reader.items(pointer)` | Async iterator over the selected JSON array. Stream-parse and deliver elements in order, in bounded internal batches. No model messages per batch. A missing pointer, non-array, malformed JSON, or element too large for the guest budget is an explicit error; never omit an item and claim a successful scan. |
| `reader.chunks()` | Async iterator over original bytes, including for a single JSON value too large to materialize. This is the format-independent escape hatch for streaming parsers and exact byte processing. |
| `reader.saveAs(relativePath)` | Export the stored bytes under the workspace write policy, without reading through the model or re-invoking the producer. No overwrite by default. Reject paths outside the workspace, including symlink escapes. Publish atomically; a failed export leaves the retained result available. |

Suggested starting budgets: 4 KiB of public content in the automatic large-result preview, 16 KiB per explicit model page, 64 KiB per byte-stream chunk. The effective model page is also bounded by the remaining tool-result budget for that response. Label omissions and provide a cursor; never emit an empty page with an unchanged cursor. When even the envelope does not fit, defer the page rather than inventing content. These are delivery limits, not limits on the size of the underlying payload. The worker requests the next batch only after consuming the previous one. `break`, cell termination and cancellation release the host reader. `exec_wait` continues an existing cell, not a second scan from the start.

Cursors are opaque and bound to payload, selector and representation. A continuation resumes sequentially rather than parsing from byte zero for every page. A first random JSON Pointer lookup may require a linear scan; do not build or promise a full index by default. Keep an incremental parser's state bounded; apply a nesting-depth limit and report it explicitly. The model is not the iteration engine: calculating an aggregate by automatically feeding every page into context defeats this design.

### Example: one invocation, three uses

Illustrative guest program; `name` and `args` identify a discovered measurement tool whose result has a `/samples` array. The maximum does not depend on what fits in the preview. Saving the result does not repeat the measurement.

```js
async function inspect(name, args) {
  const result = await tools[name].result(args);
  let max = null;
  let count = 0;
  for await (const sample of result.items('/samples')) {
    if (max === null || sample.value > max.value) {
      max = { index: count, value: sample.value };
    }
    count++;
  }
  await result.saveAs('measurements/run.json');
  return { count, max, ref: result.ref };
}
```

A later direct `read_result` can select `/samples/12/value` from `ref`. This answers “what was actually inside?” without rerunning the measurement or asking the model to read the entire array.

## 3. Storage, access and failure semantics

Extend the core output-store boundary with streaming write/read and a descriptor `{ref, mediaType, byteLength, sourceCompleteness}`. Core owns the decision to retain before truncation; runtime owns disk, authorization and retention. Inline-only small results need no second copy. Retain when a caller requests a reader or when the complete payload will not fit a delivery path that needs a reference. The direct, guest and history paths reuse the same backing content rather than writing separate spill files. For streams of unknown size, buffer at most the inline threshold before spilling. Stream-capable producers must not concatenate their payload in memory; legacy string producers have already incurred that allocation, which this change cannot undo.

Stage under session-managed storage, count bytes during writing and commit before issuing a reference. Enforce per-result and aggregate storage quotas during writing, including concurrent writers; never silently evict a live result to admit a new one. References are read-only and scoped to the owning thread and reachable branch, not bearer tokens or host paths. Resolve against authorized thread context on every open. Retain committed results across compaction and restart; release on deletion when no retained branch references them. Discard incomplete writes on cancellation and clean abandoned staging files on startup.

Distinguish `producer_failed`, `producer_succeeded_result_not_retained` (quota, disk or interrupted retention), `result_unavailable`, `invalid_selector` and `export_failed`. A direct caller may receive a bounded preview with an explicit retention failure but no reusable reference. A caller requesting a reader must receive the retention error, not an empty reader. Nothing in these paths reruns the producer. Content remains untrusted data and cannot grant additional file, tool or shell permissions.

## 4. Integration boundaries

- **Core:** introduce the public-payload/retention contract next to `ToolResult` and `executeTool`. Keep provider discovery schemas and approval/control signals out of the data payload. Bound the model result, not the program's total sequential read volume.
- **Runtime:** assemble discovery per agent; own the result store, selection, streaming parser and workspace export. Add reader operations to the worker bridge; do not expose host filesystem handles. Keep potentially large progress messages, render previews and nested-call history bounded as well. A producer duplicating public data into `metadata.result` must switch to the descriptor on the large-result path; do not strip unrelated control metadata.
- **Protocol and clients:** add an optional result descriptor to the tool item, including preview kind, shown range and continuation. Live notifications and `thread/read` must yield the same descriptor. Add a thread-scoped, bounded `result/read` RPC for inspection, paging and download chunks. TUI, extension and external hosts use the same RPC; opening a page in a client is not a new conversation turn. Old clients still receive usable preview text. Do not raise the [workspace file preview limit](../../guide/file-links.md) or expose session storage through `file/read`.

## 5. Delivery order and acceptance tests

1. **Discovery only:** search for a deferred tool, then invoke it in a new cell. Assert the same name appears in `ALL_TOOLS` and dispatches exactly once. Process a roughly 67 KiB JSON document through the existing string API and return only a selected value near the end. Cover a search miss, a direct-only hit, a disabled tool after yield, independent child state and resume. Ship this fix independently.
2. **Retain and inspect:** for a direct call above 50,000 bytes, check that the first preview contains actual data, an explicit read of the final item returns its exact value, and export reproduces the public bytes. Repeat after restart. Count producer invocations: **one**. Test multibyte page boundaries, oversized single values, wrong-branch access, quota failure and denied export. Check both live and restored tool items for accidental full-body duplication.
3. **Stream and compute:** use a stream-producing fixture larger than the 8 MiB guest limit with its unique maximum in the last record. Verify the answer, bounded outstanding read batches and no full-body worker message. Select and inspect that record afterward, cancel a second scan early, and verify reader cleanup without invalidating the result. Include malformed/truncated producer data: a partial scan must not be reported as a complete aggregate.

Out of scope: a general query language, domain-specific summaries, model-generated data indexes, retroactive reconstruction of lost originals, and converting buffered third-party transports into streaming transports. None is required to fix tool discovery or to make a retained result useful under a finite context budget.
