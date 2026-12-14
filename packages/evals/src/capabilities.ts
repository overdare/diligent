// @summary Model capability matrix contracts for catalog-wide runtime runs: support, cost policy, cells, Markdown

import type { ModelCard } from "@diligent/core/model-registry";
import type { Model } from "@diligent/core/provider-contract";
import type { RuntimeEvalExecutionResult, RuntimeEvalSuiteReport } from "./runtime-task";
import type { EvalProvider } from "./task";

export const MODEL_CAPABILITIES = [
  "basic_response",
  "tool_calling",
  "web_search",
  "image_read",
  "image_generation",
  "compaction",
] as const;
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/** Explicit allowlist: adding a matrix column must not increase automatic spend. */
export const NEW_MODEL_CAPABILITIES: readonly ModelCapability[] = [
  "basic_response",
  "tool_calling",
  "web_search",
  "image_read",
];

export type CapabilityAuthPath = "api_key" | "chatgpt_oauth" | "vertex_access_token";

const AUTH_LABELS: Record<CapabilityAuthPath, string> = {
  api_key: "API key",
  chatgpt_oauth: "ChatGPT OAuth",
  vertex_access_token: "Vertex access token",
};

/**
 * `unsupported`: Diligent does not offer the capability for this model, so nothing ran.
 * `not_run`: the capability is supported, but credentials or the environment prevented a valid live call.
 * `skipped`: the cost policy excluded the cell; nothing ran and the run does not fail.
 * None of them counts as a pass.
 */
export type CapabilityCellStatus = "pass" | "fail" | "unsupported" | "not_run" | "skipped";

export interface CapabilityCell {
  provider: EvalProvider;
  authPath: CapabilityAuthPath;
  model: string;
  capability: ModelCapability;
  status: CapabilityCellStatus;
  /** Accepted with degraded-impact diagnostics. */
  degraded?: boolean;
  code?: string;
  reason?: string;
  taskId?: string;
  elapsedMs?: number;
}

/** Matrix section of a catalog-wide runtime suite report. */
export interface RuntimeCapabilityMatrix {
  capabilities: ModelCapability[];
  cells: CapabilityCell[];
  counts: Record<CapabilityCellStatus, number>;
}

const CAPABILITY_LABELS: Record<ModelCapability, string> = {
  basic_response: "Basic response",
  tool_calling: "Tool calling",
  web_search: "Web search",
  image_read: "Image read",
  image_generation: "Image generation",
  compaction: "Compaction",
};

const STATUS_LABELS: Record<CapabilityCellStatus, string> = {
  pass: "PASS",
  fail: "FAIL",
  unsupported: "UNSUPPORTED",
  not_run: "NOT RUN",
  skipped: "SKIPPED",
};

/** Models at or above this input price per million tokens count as expensive for the default matrix. */
export const EXPENSIVE_INPUT_COST_PER_1M = 4;

export function authPathForProvider(provider: EvalProvider): CapabilityAuthPath {
  if (provider === "vertex") return "vertex_access_token";
  return provider === "chatgpt" ? "chatgpt_oauth" : "api_key";
}

/** Whether Diligent offers the capability for a model; unsupported cells are recorded without a live call. */
export function capabilitySupport(
  model: Pick<Model, "provider" | "supportsVision">,
  capability: ModelCapability,
): { supported: true } | { supported: false; reason: string } {
  if (capability === "web_search" && (model.provider === "vertex" || model.provider === "zai-coding-plan"))
    return { supported: false, reason: "The provider adapter does not offer native web search." };
  if (capability === "image_read" && !model.supportsVision)
    return { supported: false, reason: "The model card does not declare image input." };
  if (capability === "image_generation" && model.provider !== "chatgpt")
    return {
      supported: false,
      reason: "Diligent binds image generation only to ChatGPT OAuth; API-key providers have no image generation path.",
    };
  return { supported: true };
}

export type CapabilityCostPolicy = (
  model: Pick<Model, "provider" | "modelId">,
  capability: ModelCapability,
) => string | undefined;

/** Prefer release dates; approximate undated cards by provenance, then break ties by canonical ID. */
export function createCapabilityCostPolicy(
  catalog: readonly Pick<ModelCard, "provider" | "modelId" | "inputCostPer1M" | "releasedAt" | "provenance">[],
): CapabilityCostPolicy {
  const newestExpensive = new Map<string, { id: string; date: string }>();
  const expensiveKeys = new Set<string>();
  for (const model of catalog) {
    if ((model.inputCostPer1M ?? 0) < EXPENSIVE_INPUT_COST_PER_1M) continue;
    expensiveKeys.add(`${model.provider}/${model.modelId}`);
    const date = model.releasedAt ?? model.provenance?.updatedAt ?? "";
    const current = newestExpensive.get(model.provider);
    if (!current || date > current.date || (date === current.date && model.modelId > current.id))
      newestExpensive.set(model.provider, { id: model.modelId, date });
  }
  return (model, capability) => {
    if (!expensiveKeys.has(`${model.provider}/${model.modelId}`)) return undefined;
    const newest = newestExpensive.get(model.provider)?.id;
    if (model.modelId !== newest)
      return `Cost policy: only the newest expensive ${model.provider} model (${newest}) runs.`;
    return capability === "compaction" ? "Cost policy: expensive models skip compaction." : undefined;
  };
}

/** Maps one runtime execution to a matrix cell status. Authentication and usage-limit rejections are `not_run`. */
export function classifyCapabilityExecution(
  result: Pick<RuntimeEvalExecutionResult, "passed" | "status" | "failure" | "failures" | "execution">,
): Pick<CapabilityCell, "status" | "degraded" | "code" | "reason"> {
  if (result.passed) return { status: "pass", ...(result.status === "degraded" && { degraded: true }) };
  const fatal = result.execution.turns
    .flatMap((turn) => turn.coreEvents)
    .findLast((snapshot) => snapshot.event.type === "error" && snapshot.event.fatal)?.event;
  const providerReason = fatal?.type === "error" ? fatal.error.providerErrorReason : undefined;
  const authFailure = result.failures.find((failure) => failure.category === "provider_auth");
  if (authFailure || providerReason === "credentials_missing" || providerReason === "credentials_rejected")
    return {
      status: "not_run",
      code: providerReason ? `provider_auth.${providerReason}` : (authFailure?.code ?? "provider_auth.rejected"),
      reason: authFailure?.message ?? (fatal?.type === "error" ? fatal.error.message : "Authentication failed."),
    };
  if (providerReason === "usage_limit_reached")
    return {
      status: "not_run",
      code: "provider_usage_limit",
      reason: fatal?.type === "error" ? fatal.error.message : "Usage limit reached.",
    };
  return { status: "fail", code: result.failure?.code, reason: result.failure?.message };
}

export function countCapabilityCells(cells: readonly CapabilityCell[]): Record<CapabilityCellStatus, number> {
  const counts: Record<CapabilityCellStatus, number> = { pass: 0, fail: 0, unsupported: 0, not_run: 0, skipped: 0 };
  for (const cell of cells) counts[cell.status] += 1;
  return counts;
}

export function renderCapabilityMatrixMarkdown(
  report: Pick<RuntimeEvalSuiteReport, "commitSha" | "runId" | "os" | "architecture" | "startedAt">,
  matrix: RuntimeCapabilityMatrix,
): string {
  const columns = matrix.capabilities;
  const rows = new Map<string, CapabilityCell[]>();
  for (const cell of matrix.cells) {
    const key = `${cell.provider}\u0000${cell.model}`;
    rows.set(key, [...(rows.get(key) ?? []), cell]);
  }
  const { counts } = matrix;
  const lines = [
    "## Model capability matrix",
    "",
    `Commit \`${report.commitSha}\` · run \`${report.runId}\` · ${report.os}/${report.architecture} · ${report.startedAt}`,
    "",
    `PASS ${counts.pass} · FAIL ${counts.fail} · NOT RUN ${counts.not_run} · UNSUPPORTED ${counts.unsupported} · SKIPPED ${counts.skipped}`,
    "",
    `| Provider | Auth | Model | ${columns.map((capability) => CAPABILITY_LABELS[capability]).join(" | ")} |`,
    `|---|---|---|${columns.map(() => "---").join("|")}|`,
  ];
  for (const cells of rows.values()) {
    const first = cells[0]!;
    const byCapability = new Map(cells.map((cell) => [cell.capability, cell]));
    const values = columns.map((capability) => {
      const cell = byCapability.get(capability);
      if (!cell) return "-";
      return cell.degraded ? `${STATUS_LABELS[cell.status]} (degraded)` : STATUS_LABELS[cell.status];
    });
    lines.push(`| ${first.provider} | ${AUTH_LABELS[first.authPath]} | ${first.model} | ${values.join(" | ")} |`);
  }
  const problems = matrix.cells.filter((cell) => cell.status === "fail" || cell.status === "not_run");
  if (problems.length > 0) {
    lines.push("", "### Failed and not-run cells", "");
    for (const cell of problems) {
      const code = cell.code ? ` \`${cell.code}\`` : "";
      lines.push(
        `- ${STATUS_LABELS[cell.status]} ${cell.provider}/${cell.model} ${cell.capability}${code}: ${singleLine(cell.reason ?? "No detail recorded.")}`,
      );
    }
  }
  const unsupported = new Map<string, Set<string>>();
  for (const cell of matrix.cells.filter((candidate) => candidate.status === "unsupported")) {
    const key = `${cell.capability}: ${cell.reason ?? "unsupported"}`;
    unsupported.set(key, (unsupported.get(key) ?? new Set()).add(cell.provider));
  }
  if (unsupported.size > 0) {
    lines.push("", "### Unsupported", "");
    for (const [key, providers] of unsupported) lines.push(`- ${key} (${[...providers].join(", ")})`);
  }
  const skipped = new Map<string, Set<string>>();
  for (const cell of matrix.cells.filter((candidate) => candidate.status === "skipped")) {
    const key = cell.reason ?? "Skipped.";
    skipped.set(key, (skipped.get(key) ?? new Set()).add(`${cell.provider}/${cell.model}`));
  }
  if (skipped.size > 0) {
    lines.push("", "### Skipped", "");
    for (const [reason, models] of skipped) lines.push(`- ${reason} (${[...models].join(", ")})`);
  }
  return `${lines.join("\n")}\n`;
}

function singleLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 300 ? `${collapsed.slice(0, 300)}...` : collapsed;
}
