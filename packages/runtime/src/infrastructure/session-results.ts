// @summary Reuse one result store per session directory for concurrent actors and RPC readers
import { resolve } from "node:path";
import type { ToolOutputFileStore } from "@diligent/core/tool-contract";
import { createResultStore, type ResultStore } from "./result-store";
import { toolOutputStore } from "./tool-output-store";

const stores = new Map<string, ResultStore>();
export function sessionResults(sessionsDir: string): ResultStore {
  const root = resolve(sessionsDir, "results");
  let store = stores.get(root);
  if (!store) {
    store = createResultStore(root);
    stores.set(root, store);
  }
  return store;
}
export function sessionOutputStore(
  sessionsDir: string,
  legacy: ToolOutputFileStore = toolOutputStore,
): ToolOutputFileStore {
  return { save: (output) => legacy.save(output), results: sessionResults(sessionsDir) };
}
