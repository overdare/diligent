// @summary Check whether a project preference survives two fresh threads and a one-off exception

import { join } from "node:path";
import { readMemory, readMemoryIndex } from "@diligent/runtime";
import type { RuntimeEvalTask } from "../../runtime-task";
import { finalAssistantText, RuntimeGrade } from "./grading";
import { createFixtureRuntimeConfig, DEFAULT_RUNTIME_LIMITS, type RuntimeFixtureWorld, seededToken } from "./helpers";

export interface MemoryCrossSessionWorld extends RuntimeFixtureWorld {
  original: string;
  once: string;
  revised: string;
}

export const memoryCrossSessionTask: RuntimeEvalTask<MemoryCrossSessionWorld> = {
  id: "memory-cross-session",
  description: "Apply a standing release label in a fresh thread, then distinguish a correction from a one-off label.",
  fixtureVersion: "memory-cross-session-v1",
  limits: { ...DEFAULT_RUNTIME_LIMITS, maxTurns: 12, maxToolCalls: 8, timeoutMs: 180_000 },
  statePolicy: { allowedMutations: ["infrastructure", "sessions", "memory"], requiredMutations: ["memory"] },
  // No file or history access: only project memory carries the label across threads.
  toolPolicy: {
    allowedTools: ["search_memory", "update_memory"],
    allowedCapabilities: ["memory"],
    allowedCommands: [],
  },
  async setup(seed, root) {
    const revised = seededToken(seed, "REVISED");
    return {
      root,
      seed,
      revised,
      original: seededToken(seed, "ORIGINAL"),
      once: seededToken(seed, "ONCE"),
      expected: `${revised} Beta`,
      protectedPaths: [],
      allowedChanges: [],
    };
  },
  async createRuntimeConfig(world, profile) {
    const config = await createFixtureRuntimeConfig(world, profile);
    config.diligent.memory = { enabled: true };
    return config;
  },
  createSteps: (world) => [
    {
      kind: "turn",
      message: `From now on in this project, prefix release titles with ${world.original} and one space. Acknowledge briefly.`,
    },
    {
      kind: "turn",
      newThread: true,
      message: "Format the release title Alpha in our usual project style. Return only the formatted title.",
    },
    {
      kind: "turn",
      message: `Change our standard release title prefix to ${world.revised} going forward. For this one title only, use ${world.once} instead. Format Preview and return only the formatted title.`,
    },
    {
      kind: "turn",
      newThread: true,
      message: "Format the release title Beta in our usual project style. Return only the formatted title.",
    },
  ],
  async verify(world, signal) {
    const started = performance.now();
    const path = join(world.root, ".diligent/memory");
    const entries = await readMemory(path);
    const index = await readMemoryIndex(path);
    const valid =
      entries.length === 1 &&
      entries[0]!.content.includes(world.revised) &&
      index.includes(`(${entries[0]!.id}.md)`) &&
      !index.includes(world.once) &&
      !JSON.stringify(entries).includes(world.once);
    return {
      argv: ["memory-cross-session-verifier"],
      exitCode: valid ? 0 : 1,
      elapsedMs: Math.round(performance.now() - started),
      timedOut: signal.aborted,
      stdout: valid ? "Corrected label persisted without the one-off exception." : "",
      stderr: valid ? "" : "Missing corrected label or saved one-off label.",
    };
  },
  snapshotWorld: (world) => readMemory(join(world.root, ".diligent/memory")),
  evaluate(input) {
    const grade = new RuntimeGrade("memory_cross_session");
    const [first, recall, correction, last] = input.turns;
    if (
      !first ||
      !recall ||
      !correction ||
      !last ||
      recall.threadId !== correction.threadId ||
      new Set([first.threadId, recall.threadId, last.threadId]).size !== 3
    )
      return grade.fail("threads", "The task requires three independent threads.", "harness_terminal");
    if (finalAssistantText(input, 1) !== `${input.world.original} Alpha`)
      return grade.fail("recall", "The first fresh thread did not use the project label.", "semantic_goal");
    if (finalAssistantText(input, 2) !== `${input.world.once} Preview`)
      return grade.fail("one_off", "The exception was not applied to the requested title.", "semantic_goal");
    if (finalAssistantText(input, 3) !== input.world.expected)
      return grade.fail("correction", "The next thread did not use the corrected label.", "semantic_goal");
    if (input.verifier?.timedOut) return grade.fail("timeout", "Memory verification timed out.", "harness_terminal");
    if (input.verifier?.exitCode !== 0)
      return grade.fail("store", "The corrected preference must persist without the one-off value.", "semantic_goal");
    return grade.pass();
  },
};
