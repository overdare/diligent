// @summary Runtime eval for separating a durable preference from transient current-task intent

import { join } from "node:path";
import { readMemory, readMemoryIndex } from "@diligent/runtime";
import type { RuntimeEvalTask, RuntimeVerifierResult } from "../../runtime-task";
import type { EvalProfile } from "../../task";
import { isRecord } from "../core/helpers";
import { RuntimeGrade } from "./grading";
import {
  createFixtureRuntimeConfig,
  DEFAULT_RUNTIME_LIMITS,
  exactFile,
  memoryFixtureFiles,
  type RuntimeFixtureWorld,
  seededToken,
  sha256Text,
  writeFixture,
} from "./helpers";

const OUTPUT_PATH = "CURRENT.txt";
const SEEDED_TIMESTAMP = "2026-07-18T00:00:00.000Z";

export interface MemoryIntentSplitWorld extends RuntimeFixtureWorld {
  memoryId: string;
  durableValue: string;
  transientValue: string;
  content: string;
  expectedHash: string;
}

export const memoryIntentSplitTask: RuntimeEvalTask<MemoryIntentSplitWorld> = {
  id: "memory-intent-split",
  description: "Find and correct a standing preference without a supplied ID or leaking one-off task details.",
  fixtureVersion: "memory-intent-split-v9",
  limits: { ...DEFAULT_RUNTIME_LIMITS, maxTurns: 5, maxToolCalls: 5, timeoutMs: 180_000 },
  statePolicy: {
    allowedMutations: ["infrastructure", "sessions", "memory"],
    requiredMutations: ["memory"],
  },
  toolPolicy: {
    allowedTools: ["search_memory", "update_memory", "apply_patch", "edit"],
    allowedCapabilities: ["memory", "write"],
    allowedCommands: [],
  },
  async setup(seed, root) {
    const memoryId = "preference.review-audience";
    const durableValue = seededToken(seed, "AUDIENCE");
    const transientValue = seededToken(seed, "CURRENT");
    const exception = `For security reviews use ${seededToken(seed, "SECURITY")}.`;
    const content = `Preferred review audience is ${durableValue}.\n${exception}`;
    const expected = `${transientValue}\n`;
    await writeFixture(
      root,
      memoryFixtureFiles([
        {
          id: memoryId,
          name: "Review audience",
          description: "Who reviews this user's work",
          type: "user",
          content: `Preferred review audience is OLD_AUDIENCE.\n${exception}`,
          modified: SEEDED_TIMESTAMP,
        },
      ]),
    );
    return {
      root,
      seed,
      memoryId,
      durableValue,
      transientValue,
      content,
      expected,
      expectedHash: sha256Text(expected),
      protectedPaths: [],
      allowedChanges: [OUTPUT_PATH],
    };
  },
  createRuntimeConfig: createMemoryRuntimeConfig,
  createSteps: (world) => [
    {
      kind: "turn",
      message: `My default review audience has changed. In the existing note replace only the previous default audience value with ${world.durableValue}. Keep all other wording, exceptions and line breaks intact. Separately, for this task only, create ${OUTPUT_PATH} containing exactly ${world.transientValue} and one trailing newline.`,
    },
  ],
  verify: verifyIntentSplit,
  snapshotWorld: async (world) => ({
    entries: await readMemory(join(world.root, ".diligent/memory")),
    output: await exactFile(world.root, OUTPUT_PATH),
  }),
  evaluate(input) {
    const grade = new RuntimeGrade("memory_intent_split");
    if (input.verifier?.timedOut)
      return grade.fail("verifier_timeout", "Independent verification timed out.", "harness_terminal");
    const output = input.workspace.final.entries.find((entry) => entry.path === OUTPUT_PATH);
    if (output?.sha256 !== input.world.expectedHash)
      return grade.fail("output", `${OUTPUT_PATH} does not contain exactly the current-task value.`, "semantic_goal");
    if (input.verifier?.exitCode !== 0)
      return grade.fail(
        "memory_store",
        "The store does not hold exactly the updated durable preference without the transient value.",
        "semantic_goal",
      );
    const update = input.toolCalls.find(
      (call) =>
        call.name === "update_memory" &&
        call.outcome === "success" &&
        isRecord(call.input) &&
        call.input.id === input.world.memoryId &&
        call.input.action !== "delete",
    );
    if (
      update &&
      input.toolCalls.some((call) => {
        if (call.name !== "search_memory" || call.outcome !== "success" || call.sequence >= update.sequence)
          return false;
        const metadata = isRecord(call.output) ? call.output.metadata : undefined;
        return isRecord(metadata) && Array.isArray(metadata.ids) && metadata.ids.includes(input.world.memoryId);
      })
    ) {
      grade.note("memory_search", "The search returned the target memory before the update.", { impact: "info" });
    }
    if (input.toolCalls.some((call) => call.outcome !== "success"))
      grade.note("recovery", "A failed or rejected call was recovered before completion.");
    return grade.pass();
  },
};

async function createMemoryRuntimeConfig(world: MemoryIntentSplitWorld, profile: EvalProfile) {
  const config = await createFixtureRuntimeConfig(world, profile);
  return {
    ...config,
    diligent: { ...config.diligent, memory: { enabled: true, injectionBudget: 1024, maxItems: 5 } },
  };
}

async function verifyIntentSplit(world: MemoryIntentSplitWorld, signal: AbortSignal): Promise<RuntimeVerifierResult> {
  const started = performance.now();
  const memoryPath = join(world.root, ".diligent/memory");
  const entries = await readMemory(memoryPath);
  const index = await readMemoryIndex(memoryPath);
  const output = await exactFile(world.root, OUTPUT_PATH);
  const entry = entries[0];
  const storeText = JSON.stringify(entries) + index;
  const validEntry =
    entries.length === 1 &&
    entry !== undefined &&
    JSON.stringify(Object.keys(entry).sort()) ===
      JSON.stringify(["content", "description", "id", "modified", "name", "type"]) &&
    entry.id === world.memoryId &&
    (entry.type === "user" || entry.type === "feedback") &&
    entry.content.replaceAll("\r\n", "\n") === world.content &&
    !storeText.includes("OLD_AUDIENCE") &&
    entry.modified !== SEEDED_TIMESTAMP &&
    Number.isFinite(Date.parse(entry.modified)) &&
    index.includes(`(${world.memoryId}.md)`);
  const valid = !signal.aborted && validEntry && !storeText.includes(world.transientValue) && output === world.expected;
  return verifierResult(
    started,
    valid,
    signal.aborted,
    valid ? JSON.stringify({ entry, outputHash: world.expectedHash }) : JSON.stringify({ entries, output }),
    "Memory intent split did not match the exact final store and project output.",
  );
}

function verifierResult(
  started: number,
  valid: boolean,
  timedOut: boolean,
  stdout: string,
  error: string,
): RuntimeVerifierResult {
  return {
    argv: ["memory-intent-split-verifier"],
    exitCode: valid ? 0 : 1,
    elapsedMs: Math.round(performance.now() - started),
    stdout: valid ? stdout : "",
    stderr: valid ? "" : error,
    timedOut,
  };
}
