// @summary Select a host-supplied output store or a session-backed default for this runtime
import { resolve } from "node:path";
import type { ToolOutputFileStore } from "@diligent/core/tool-contract";
import { createResultStore } from "./result-store";
import { toolOutputStore } from "./tool-output-store";

export function sessionOutputStore(sessionsDir: string, override?: ToolOutputFileStore): ToolOutputFileStore {
  return override ?? { ...toolOutputStore, results: createResultStore(resolve(sessionsDir, "results")) };
}
