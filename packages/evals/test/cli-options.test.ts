// @summary Tests eval commands and optional investigation, capability, and unattended-auth options

import { describe, expect, test } from "bun:test";
import { defaultReportPath, selectCapabilityTasks, selectCoreTasks, selectRuntimeTasks } from "../src/cli";
import { parseCliOptions } from "../src/cli-options";
import { CORE_EVAL_TASKS } from "../src/tasks/core";
import { RUNTIME_EVAL_TASKS } from "../src/tasks/runtime";

describe("parseCliOptions", () => {
  test("selects the complete core suite by default", () => {
    expect(parseCliOptions(["core"])).toEqual({ command: "core", help: false });
  });

  test("accepts the runtime suite selector", () => {
    expect(parseCliOptions(["runtime"])).toEqual({ command: "runtime", help: false });
  });

  test("accepts a catalog-wide runtime run with an optional capability filter", () => {
    expect(
      parseCliOptions(["runtime", "--models", "catalog", "--provider", "gemini", "--capability", "web_search"]),
    ).toEqual({
      command: "runtime",
      models: "catalog",
      provider: "gemini",
      capability: "web_search",
      help: false,
    });
    expect(() => parseCliOptions(["runtime", "--models", "all"])).toThrow('Invalid models scope "all"');
    expect(() => parseCliOptions(["runtime", "--models", "catalog", "--capability", "video"])).toThrow(
      'Invalid capability "video"',
    );
    expect(() => parseCliOptions(["runtime", "--capability", "web_search"])).toThrow("requires --models catalog");
    expect(() => parseCliOptions(["core", "--models", "catalog"])).toThrow("only to the runtime suite");
    expect(() => parseCliOptions(["runtime", "--models", "catalog", "--task", "project-fix"])).toThrow(
      "use --capability",
    );
  });

  test("the new-model probe excludes compaction and image generation even for a single explicit model", () => {
    const args = ["runtime", "--models", "catalog", "--capability", "new_model"];
    expect(() => parseCliOptions(args)).toThrow("requires --provider and --model");
    const options = parseCliOptions([...args, "--provider", "openai", "--model", "new"]);
    expect(selectCapabilityTasks(options.capability).map((task) => task.capability)).toEqual([
      "basic_response",
      "tool_calling",
      "web_search",
      "image_read",
    ]);
  });

  test("accepts unattended ChatGPT options and the login command", () => {
    expect(
      parseCliOptions(["runtime", "--provider", "chatgpt", "--non-interactive", "--chatgpt-auth-file", "a.jsonc"]),
    ).toMatchObject({ nonInteractive: true, chatgptAuthFile: "a.jsonc" });
    expect(parseCliOptions(["chatgpt-login", "--chatgpt-auth-file", "a.jsonc"])).toEqual({
      command: "chatgpt-login",
      chatgptAuthFile: "a.jsonc",
      help: false,
    });
  });

  test("uses suite-specific default report paths", () => {
    const now = new Date("2026-07-18T00:00:00.000Z");
    expect(defaultReportPath("core", now)).toContain("core-2026-07-18T00-00-00.000Z.json");
    expect(defaultReportPath("runtime", now)).toContain("runtime-2026-07-18T00-00-00.000Z.json");
  });

  test("allows a reconstruction seed", () => {
    expect(parseCliOptions(["core", "--seed", "recorded-seed"])).toMatchObject({
      seed: "recorded-seed",
    });
  });

  test("rejects the removed canonical option", () => {
    expect(() => parseCliOptions(["core", "--canonical"])).toThrow('Unknown eval option "--canonical"');
  });

  test("rejects effort overrides because eval effort is fixed", () => {
    expect(() => parseCliOptions(["core", "--effort", "high"])).toThrow('Unknown eval option "--effort"');
  });

  test("accepts provider and task filters", () => {
    expect(parseCliOptions(["core", "--provider", "anthropic", "--task", "single-tool"])).toMatchObject({
      provider: "anthropic",
      task: "single-tool",
    });
  });

  test("accepts Gemini only when explicitly selected", () => {
    expect(parseCliOptions(["core", "--provider", "gemini"])).toMatchObject({
      provider: "gemini",
    });
  });

  test("accepts local ChatGPT OAuth only when explicitly selected", () => {
    expect(parseCliOptions(["runtime", "--provider", "chatgpt", "--model", "gpt-5.5"])).toMatchObject({
      provider: "chatgpt",
      model: "gpt-5.5",
    });
  });
});

describe("task selection", () => {
  test("selects every task when no task filter is given", () => {
    expect(selectCoreTasks()).toHaveLength(CORE_EVAL_TASKS.length);
    expect(selectRuntimeTasks()).toHaveLength(RUNTIME_EVAL_TASKS.length);
  });

  test("selects exactly one requested task", () => {
    expect(selectCoreTasks("image-tool-result").map((task) => task.id)).toEqual(["image-tool-result"]);
    expect(selectRuntimeTasks("file-roundtrip").map((task) => task.id)).toEqual(["file-roundtrip"]);
  });
});
