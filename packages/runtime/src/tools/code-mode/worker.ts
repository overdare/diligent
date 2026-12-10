// @summary Code mode guest bootstrap: runs in a Bun Worker and evaluates one exec script in a node:vm context

import type * as NodePath from "node:path";
import type * as NodeUrl from "node:url";
import type * as NodeVm from "node:vm";

/**
 * Messages the host sends to the worker. `store` values are JSON text so the guest parses them in its own realm.
 */
export type CodeModeHostMessage =
  | {
      type: "start";
      code: string;
      cwd: string;
      tools: Array<{ globalName: string; name: string; description: string }>;
      store: Record<string, string>;
    }
  | { type: "tool_result"; id: number; ok: true; value: string }
  | { type: "tool_result"; id: number; ok: false; error: string };

/** Messages the worker sends to the host. */
export type CodeModeWorkerMessage =
  | {
      type: "tool_call";
      id: number;
      name: string;
      input: unknown;
      moduleSource?: true;
      returnReader?: true;
      reader?: {
        ref: string;
        operation: "items" | "chunks" | "export";
        cursor?: string;
        pointer?: string;
        path?: string;
      };
    }
  | { type: "text"; text: string }
  | { type: "image"; imageUrl: string }
  | { type: "store"; key: string; value: string }
  | { type: "yield" }
  | { type: "done"; error?: string };

/**
 * Worker entrypoint. Serialized with `Function#toString` into a Blob worker so single-file
 * `bun build --compile` binaries need no extra entrypoint; it must not reference module scope.
 * `node:vm` keeps Bun/Node globals out of the guest realm, but it is not a security boundary.
 */
export function codeModeWorkerMain(): void {
  const vm = process.getBuiltinModule("node:vm") as typeof NodeVm;
  const path = process.getBuiltinModule("node:path") as typeof NodePath;
  const { pathToFileURL } = process.getBuiltinModule("node:url") as typeof NodeUrl;
  const pending = new Map<number, { resolve: (value: string) => void; reject: (error: unknown) => void }>();
  const exitSignal = Symbol("exit");
  let finished = false;
  let inModuleEvaluation = false;
  let nextCallId = 0;

  const stringify = (value: unknown): string => {
    if (typeof value === "string") return value;
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch {
      // Fall through to String() for cyclic or non-serializable values.
    }
    return String(value);
  };

  const describeError = (error: unknown): string => {
    if (error && typeof error === "object") {
      const { name, message, stack } = error as { name?: unknown; message?: unknown; stack?: unknown };
      let header: string | undefined;
      if (typeof message === "string") {
        header = `${typeof name === "string" ? name : "Error"}: ${message}`;
      }
      let frames: string[];
      if (typeof stack === "string") {
        frames = stack
          .split("\n")
          .filter((line) => line.includes("exec.js") || line.includes("file://"))
          .map((line) => line.trim());
      } else {
        frames = [];
      }
      if (header) return [header, ...frames.map((frame) => `    ${frame}`)].join("\n");
    }
    return stringify(error);
  };

  // biome-ignore lint/plugin/no-tiny-function: eight readers share this guarded property read
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;

  // Bun's SyntaxError carries only the line, so the location is recovered with Bun's own parser.
  const describeSyntaxError = (code: string, prefix: string, error: unknown): string => {
    const message = field(error, "message");
    const header = `SyntaxError: ${typeof message === "string" ? message : String(error)}`;
    let location: { line: number; column?: number; detail?: string } | undefined;
    try {
      new Bun.Transpiler({ loader: "js" }).transformSync(`${prefix}${code}\n})()`);
    } catch (parseError) {
      const errors = field(parseError, "errors");
      const first = Array.isArray(errors) ? errors[0] : parseError;
      const position = field(first, "position");
      const line = field(position, "line");
      const column = field(position, "column");
      const detail = field(first, "message");
      if (typeof line === "number" && typeof column === "number") {
        location = {
          line,
          column: Math.max(1, line === 1 ? column - prefix.length : column),
          ...(typeof detail === "string" ? { detail } : {}),
        };
      }
    }
    const engineLine = field(error, "line");
    if (!location && typeof engineLine === "number" && engineLine > 0) location = { line: engineLine };
    const lines = code.split("\n");
    // Errors at end of input point at the wrapper's closing line; report the last source line instead.
    if (location && location.line > lines.length) location = { line: lines.length, detail: location.detail };
    const out = [header];
    if (location) {
      const at = `exec.js:${location.line}${location.column ? `:${location.column}` : ""}`;
      out.push(`    at ${at}${location.detail ? ` (${location.detail})` : ""}`);
      const width = String(location.line).length;
      // biome-ignore lint/plugin/no-tiny-function: names the message clipping rule used by two messages
      const clip = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}...` : text);
      if (location.line > 1) {
        out.push(`  ${String(location.line - 1).padStart(width)} | ${clip(lines[location.line - 2])}`);
      }
      out.push(`  ${location.line} | ${clip(lines[location.line - 1])}`);
      if (location.column && location.column <= 157) {
        out.push(`  ${" ".repeat(width)} | ${" ".repeat(location.column - 1)}^`);
      }
    }
    if (/Unterminated string|Unexpected EOF/.test(`${header} ${location?.detail ?? ""}`)) {
      out.push(
        "Hint: a \"...\" or '...' string cannot contain a raw line break. Use a template literal (`...`) for multi-line text (escape ` and ${ inside it), or write \\n.",
      );
    }
    return out.join("\n");
  };

  const finish = (error?: string) => {
    if (finished) return;
    finished = true;
    const message = error === undefined ? { type: "done" } : { type: "done", error };
    // The host terminates the worker on "done". An exit() from a module initializer must
    // unwind Bun's synchronous native evaluation frame before termination is safe.
    if (inModuleEvaluation) queueMicrotask(() => postMessage(message));
    else postMessage(message);
  };

  const run = (start: Extract<CodeModeHostMessage, { type: "start" }>) => {
    const context = vm.createContext({});
    const GuestPromise = vm.runInContext("Promise", context) as PromiseConstructor;
    const GuestError = vm.runInContext("Error", context) as ErrorConstructor;
    const guestJson = vm.runInContext("JSON", context) as JSON;
    const store = new Map(Object.entries(start.store));
    const timers = new Map<number, Timer>();
    let nextTimerId = 0;

    type Call = Extract<CodeModeWorkerMessage, { type: "tool_call" }>;
    const requestTool = (
      name: string,
      input: unknown,
      moduleSource?: true,
      returnReader?: true,
      reader?: Call["reader"],
    ): Promise<string> => {
      if (finished) return GuestPromise.reject(new GuestError("exec cell has finished"));
      // Promises and errors are guest-realm objects, including when a nested call fails.
      const { promise, resolve, reject } = GuestPromise.withResolvers<string>();
      const id = nextCallId++;
      pending.set(id, { resolve, reject: (message) => reject(new GuestError(String(message))) });
      postMessage({ type: "tool_call", id, name, input, moduleSource, returnReader, reader });
      return promise;
    };
    const GuestBytes = vm.runInContext("Uint8Array", context) as Uint8ArrayConstructor;
    const openResult = (ref: string) => {
      const read = (options: Omit<NonNullable<Call["reader"]>, "ref">) =>
        requestTool("read_result", {}, undefined, undefined, { ...options, ref }).then((value) =>
          guestJson.parse(value),
        );
      return Object.freeze({
        ref,
        async *items(pointer = "") {
          let cursor: string | undefined;
          do {
            const page = await read({ operation: "items", pointer, cursor });
            yield* page.value;
            cursor = page.cursor;
          } while (cursor);
        },
        async *chunks() {
          let cursor: string | undefined;
          do {
            const page = await read({ operation: "chunks", cursor });
            yield GuestBytes.from(Buffer.from(page.value, "base64"));
            cursor = page.cursor;
          } while (cursor);
        },
        saveAs: (path: string) => read({ operation: "export", path }),
      });
    };
    const createToolFunction = (tool: (typeof start.tools)[number]) => {
      const invoke = (input?: unknown, returnReader?: true): Promise<string> => {
        try {
          const wireInput = input === undefined ? {} : JSON.parse(JSON.stringify(input));
          return requestTool(tool.name, wireInput, undefined, returnReader);
        } catch (error) {
          return GuestPromise.reject(
            new GuestError(`tools.${tool.globalName}: input must be JSON-serializable (${String(error)})`),
          );
        }
      };
      return Object.assign((input?: unknown) => invoke(input), {
        result: (input?: unknown) => invoke(input, true).then(openResult),
      });
    };
    // Built from entries rather than `tools[name] = fn`, which CodeQL reports as a write keyed by message data
    // (js/remote-property-injection). The names come from the host; the object keeps a null prototype.
    const tools: Record<string, (input?: unknown) => Promise<string>> = Object.setPrototypeOf(
      Object.fromEntries(start.tools.map((tool) => [tool.globalName, createToolFunction(tool)])),
      null,
    );

    // Each explicit load gets its own graph. Intern records before linking so shared and cyclic imports
    // resolve to the same module, without racing another concurrent load or retaining stale source.
    const importModule = async (specifier: string) => {
      const records = new Map<string, Promise<NodeVm.SourceTextModule>>();
      const resolvePath = (name: string, base: string) => {
        if (typeof name !== "string" || (!path.isAbsolute(name) && (!/^\.{1,2}\//.test(name) || name.includes("\\")))) {
          throw new GuestError(
            `Expected an absolute path or a relative path using ./ or ../ and forward slashes: ${String(name)}`,
          );
        }
        return path.resolve(base, name);
      };
      const readModule = async (filename: string) => {
        try {
          const source = await requestTool("read", { file_path: filename }, true);
          // Bun needs sourceURL for evaluation stack frames and parses lazily at dependencySpecifiers.
          const url = pathToFileURL(filename).href;
          const mod = new vm.SourceTextModule(`${source}\n//# sourceURL=${url}`, {
            context,
            identifier: filename,
            initializeImportMeta(meta) {
              meta.url = url;
            },
          });
          void mod.dependencySpecifiers;
          return mod;
        } catch (error) {
          throw new GuestError(`${filename}: ${describeError(error)}`);
        }
      };
      const getModule = (filename: string) => {
        let record = records.get(filename);
        if (!record) {
          record = readModule(filename);
          records.set(filename, record);
        }
        return record;
      };
      const filename = resolvePath(specifier, start.cwd);
      const entry = await getModule(filename);
      try {
        await entry.link((name, parent) => getModule(resolvePath(name, path.dirname(parent.identifier))));
        let evaluation: Promise<void>;
        inModuleEvaluation = true;
        try {
          evaluation = entry.evaluate();
        } finally {
          inModuleEvaluation = false;
        }
        await evaluation;
        return entry.namespace;
      } catch (error) {
        throw new GuestError(`${filename}: ${describeError(error)}`);
      }
    };

    Object.assign(context, {
      tools: Object.freeze(tools),
      results: Object.freeze({ open: openResult }),
      importModule: (specifier: string) => GuestPromise.resolve(importModule(specifier)),
      ALL_TOOLS: guestJson.parse(
        JSON.stringify(start.tools.map(({ globalName, description }) => ({ name: globalName, description }))),
      ),
      text: (value: unknown) => {
        if (!finished) postMessage({ type: "text", text: stringify(value) });
      },
      image: (value: unknown) => {
        let imageUrl: string | undefined;
        if (typeof value === "string") {
          imageUrl = value;
        } else if (
          value &&
          typeof value === "object" &&
          typeof (value as { image_url?: unknown }).image_url === "string"
        ) {
          imageUrl = (value as { image_url: string }).image_url;
        } else {
          imageUrl = undefined;
        }
        if (imageUrl === undefined) throw new GuestError("image() expects a data: URL string or { image_url }");
        if (!finished) postMessage({ type: "image", imageUrl });
      },
      exit: () => {
        finish();
        throw exitSignal;
      },
      store: (key: unknown, value: unknown) => {
        if (typeof key !== "string") throw new GuestError("store() key must be a string");
        const json = JSON.stringify(value);
        if (json === undefined) throw new GuestError("store() value must be JSON-serializable");
        store.set(key, json);
        postMessage({ type: "store", key, value: json });
      },
      load: (key: unknown) => {
        const json = typeof key === "string" ? store.get(key) : undefined;
        return json === undefined ? undefined : guestJson.parse(json);
      },
      yield_control: () => {
        if (!finished) postMessage({ type: "yield" });
      },
      setTimeout: (callback: unknown, delayMs?: unknown) => {
        if (typeof callback !== "function") throw new GuestError("setTimeout() callback must be a function");
        const id = ++nextTimerId;
        timers.set(
          id,
          setTimeout(
            () => {
              timers.delete(id);
              callback();
            },
            typeof delayMs === "number" ? delayMs : 0,
          ),
        );
        return id;
      },
      clearTimeout: (id?: unknown) => {
        if (typeof id !== "number") return;
        clearTimeout(timers.get(id));
        timers.delete(id);
      },
    });
    // Bun's vm exposes `console` by default; the guest contract has none (use text()).
    vm.runInContext("delete globalThis.console", context);
    let completion: unknown;
    // The leading await moves the body out of the synchronous runInContext frame: Bun 1.3 crashes the
    // process when a worker is terminated while blocked inside runInContext (e.g. `while (true) {}`).
    // The prefix shares line 1 so reported line numbers match the model's source (Bun ignores lineOffset).
    const prefix = "(async () => { await undefined; ";
    try {
      const script = new vm.Script(`${prefix}${start.code}\n})()`, { filename: "exec.js" });
      completion = script.runInContext(context);
    } catch (error) {
      // The body runs after the leading await, so a synchronous throw here is a parse error.
      finish(
        field(error, "name") === "SyntaxError" ? describeSyntaxError(start.code, prefix, error) : describeError(error),
      );
      return;
    }
    Promise.resolve(completion).then(
      (value) => {
        if (value !== undefined && !finished) postMessage({ type: "text", text: stringify(value) });
        finish();
      },
      (error) => finish(error === exitSignal ? undefined : describeError(error)),
    );
  };

  self.onmessage = (event: MessageEvent<CodeModeHostMessage>) => {
    const origin = event.origin;
    if (origin && origin !== "null" && origin !== self.location.origin) return;

    const message = event.data;
    if (message.type === "start") {
      run(message);
      return;
    }
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.ok) call.resolve(message.value);
    else call.reject(message.error);
  };
}
