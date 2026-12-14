// @summary Merge partial main-branch matrices without treating a missed measurement as a regression or recovery
import { appendFile } from "node:fs/promises";
import type { CapabilityCell } from "./capabilities";
import type { RuntimeEvalSuiteReport } from "./runtime-task";

type Run = Pick<RuntimeEvalSuiteReport, "runId" | "runAttempt" | "startedAt">;
type Cell = Pick<CapabilityCell, "provider" | "model" | "capability" | "status">;
type Measurement = Run & Cell;

export function updateHistory(previous: readonly Measurement[], run: Run, cells: readonly Cell[]) {
  const latest = new Map(previous.map((item) => [`${item.provider}/${item.model}/${item.capability}`, item]));
  const regressions: Measurement[] = [];
  for (const { provider, model, capability, status } of cells) {
    if (status !== "pass" && status !== "fail") continue;
    // Never copy provider messages, prompts, tool results or authentication details into history.
    const { runId, runAttempt, startedAt } = run;
    const current = { provider, model, capability, status, runId, runAttempt, startedAt };
    const id = `${provider}/${model}/${capability}`;
    const last = latest.get(id);
    if (last && Date.parse(last.startedAt) >= Date.parse(startedAt)) continue;
    if (last?.status === "pass" && status === "fail") regressions.push(last);
    latest.set(id, current);
  }
  return { history: [...latest.values()], regressions };
}

if (import.meta.main) {
  const previous = Bun.file("previous/history.json");
  let history: Measurement[] = (await previous.exists()) ? await previous.json() : [];
  const regressions: string[] = [];
  const runs = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs`;
  let count = 0;
  let notRun = 0;
  for await (const file of new Bun.Glob("reports/**/runtime-*.json").scan()) {
    const report: RuntimeEvalSuiteReport = await Bun.file(file).json();
    if (!report.matrix || report.runId !== process.env.GITHUB_RUN_ID || report.ref !== "refs/heads/main")
      throw new Error(`Expected a main-branch matrix for this run: ${file}`);
    count += report.matrix.cells.length;
    notRun += report.matrix.counts.not_run;
    const result = updateHistory(history, report, report.matrix.cells);
    history = result.history;
    for (const last of result.regressions) {
      const identity = `${last.provider}/${last.model} ${last.capability}`.replace(/[`\r\n@]/g, "_");
      const pass = `${runs}/${last.runId}/attempts/${last.runAttempt}`;
      const fail = `${runs}/${report.runId}/attempts/${report.runAttempt}`;
      regressions.push(`- \`${identity}\`: [PASS](${pass}) → [FAIL](${fail})`);
    }
  }
  if (!count) throw new Error("No catalog results to compare.");
  await Bun.write("history.json", JSON.stringify(history));
  const summary = [
    "## Model compatibility",
    "",
    `${count} cells · ${notRun} not run · ${regressions.length} regressions`,
    "",
    ...regressions,
    "",
  ].join("\n");
  if (regressions.length) await Bun.write("regressions.md", summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
