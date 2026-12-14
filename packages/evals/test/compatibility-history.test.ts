// @summary Only a new failure after a measured pass should alert, even across partial catalog runs
import { expect, test } from "bun:test";
import { updateHistory } from "../src/compatibility-history";

const cell = { provider: "openai", model: "shared", capability: "basic_response", status: "pass" } as const;
const fail = { ...cell, status: "fail" } as const;
const first = { runId: "101", runAttempt: "1", startedAt: "2026-01-01T00:00:00Z" };
const second = { runId: "102", runAttempt: "1", startedAt: "2026-01-02T00:00:00Z" };
const retry = { ...second, runAttempt: "2", startedAt: "2026-01-03T00:00:00Z" };

test("alerts once per regression and rearms after recovery", () => {
  const baseline = updateHistory([], first, [cell]);
  const regression = updateHistory(baseline.history, second, [fail]);
  expect(regression.regressions).toEqual([{ ...cell, ...first }]);
  expect(updateHistory(regression.history, retry, [fail]).regressions).toEqual([]);
  const recovered = updateHistory(regression.history, retry, [cell]);
  const next = { ...retry, runId: "103", runAttempt: "1", startedAt: "2026-01-04T00:00:00Z" };
  expect(updateHistory(recovered.history, next, [fail]).regressions).toEqual([{ ...cell, ...retry }]);
});

test("authentication, skipped cells and unrelated failures do not replace a valid measurement", () => {
  const baseline = updateHistory([], first, [cell]);
  for (const status of ["not_run", "unsupported", "skipped"] as const) {
    const partial = updateHistory(baseline.history, second, [
      { ...cell, status },
      { ...fail, provider: "chatgpt" },
      { ...fail, model: "new" },
      { ...fail, capability: "tool_calling" },
    ]);
    expect(partial.regressions).toEqual([]);
    expect(updateHistory(partial.history, retry, [fail]).regressions).toEqual([{ ...cell, ...first }]);
  }
});

test("an older report finishing late cannot roll back a newer observation", () => {
  const baseline = updateHistory([], second, [cell]);
  expect(updateHistory(baseline.history, first, [fail])).toEqual(baseline);
});
