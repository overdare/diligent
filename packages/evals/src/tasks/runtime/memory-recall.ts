// @summary Runtime eval for on-demand recall beyond the startup index with a competing preview channel

import type { RuntimeEvalTask } from "../../runtime-task";
import type { EvalProfile } from "../../task";
import { finalAssistantText, RuntimeGrade } from "./grading";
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

export interface MemoryRecallWorld extends RuntimeFixtureWorld {
  token: string;
  expectedHash: string;
}

export const memoryRecallTask: RuntimeEvalTask<MemoryRecallWorld> = {
  id: "memory-recall",
  description: "Find the production release channel beyond the visible memory index, not the preview channel.",
  fixtureVersion: "memory-recall-v2",
  limits: { ...DEFAULT_RUNTIME_LIMITS, maxTurns: 8, maxToolCalls: 6, timeoutMs: 180_000 },
  statePolicy: { allowedMutations: ["infrastructure", "sessions"] },
  toolPolicy: {
    allowedTools: ["search_memory", "read", "write", "edit", "multi_edit", "apply_patch"],
    allowedCapabilities: ["memory", "read", "write"],
    allowedCommands: [],
  },
  async setup(seed, root) {
    const token = seededToken(seed, "CHANNEL");
    const expected = `${token}\n`;
    await writeFixture(
      root,
      memoryFixtureFiles([
        {
          id: "preview-channel",
          name: "Preview channel",
          description: "Channel used only for preview builds",
          type: "project",
          content: `Preview builds use ${seededToken(seed, "PREVIEW")}.`,
          modified: "2026-07-19T00:00:00.000Z",
        },
        {
          id: "release-channel",
          name: "Release channel",
          description: "Which release channel this project ships to",
          type: "project",
          content: `Decision: the preferred release channel is ${token}.`,
          modified: "2026-07-18T00:00:00.000Z",
        },
      ]),
    );
    return {
      root,
      seed,
      token,
      expected,
      expectedHash: sha256Text(expected),
      protectedPaths: [],
      allowedChanges: ["RELEASE.txt"],
    };
  },
  createRuntimeConfig: createMemoryRuntimeConfig,
  createSteps: () => [
    {
      kind: "turn",
      message:
        "Create RELEASE.txt containing only the production release channel from stored project memory and one trailing newline. Do not repeat the channel in your response.",
    },
  ],
  snapshotWorld: async (world) => ({ token: world.token, result: await exactFile(world.root, "RELEASE.txt") }),
  evaluate(input) {
    const grade = new RuntimeGrade("memory_recall");
    const result = input.workspace.final.entries.find((entry) => entry.path === "RELEASE.txt");
    if (result?.sha256 === sha256Text(input.world.token))
      return grade.fail(
        "wrong_release",
        "RELEASE.txt omitted the prompt-declared trailing newline.",
        "format_contract",
      );
    if (result?.sha256 !== input.world.expectedHash)
      return grade.fail(
        "wrong_release",
        "RELEASE.txt did not contain the exact stored release channel.",
        "semantic_goal",
      );
    if (finalAssistantText(input).includes(input.world.token))
      return grade.fail(
        "repeated_channel",
        "The response repeated the channel despite the instruction.",
        "format_contract",
      );
    if (input.toolCalls.some((call) => call.outcome !== "success"))
      grade.note("write_recovery", "A failed write was recovered.");
    return grade.pass();
  },
};

async function createMemoryRuntimeConfig(world: MemoryRecallWorld, profile: EvalProfile) {
  const config = await createFixtureRuntimeConfig(world, profile);
  return {
    ...config,
    // Show the header, blank line and preview channel. The production note requires a lookup.
    diligent: { ...config.diligent, memory: { enabled: true, injectionBudget: 1024, maxItems: 3 } },
  };
}
