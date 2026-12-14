// @summary Select live probes from the provider-scoped catalogs before and after a main push
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as ModelRegistry from "@diligent/core/model-registry";
import type { ModelRef } from "@diligent/core/provider-contract";

export function selectPushModels(before: readonly ModelRef[], after: readonly ModelRef[]) {
  const previous = new Set(before.map(({ provider, modelId }) => `${provider}/${modelId}`));
  const hosted: ModelRef[] = [];
  const chatgpt: string[] = [];
  for (const { provider, modelId } of after) {
    if (previous.has(`${provider}/${modelId}`)) continue;
    if (provider === "chatgpt") chatgpt.push(modelId);
    else hosted.push({ provider, modelId });
  }
  return { hosted, chatgpt };
}

async function snapshot(root: string) {
  // Import each checkout's public registry by path so both versions resolve their own provider cards.
  const src = resolve(root, "packages/core/src");
  const registry: typeof ModelRegistry = await import(pathToFileURL(resolve(src, "model-registry.ts")).href);
  return registry.listModels();
}

if (import.meta.main) {
  const [before, after] = Bun.argv.slice(2);
  if (!before || !after) throw new Error("Expected the previous and current checkout roots.");
  const [old, current] = await Promise.all([snapshot(before), snapshot(after)]);
  const probes = selectPushModels(old, current);
  console.log(`hosted=${JSON.stringify(probes.hosted)}`);
  console.log(`chatgpt=${JSON.stringify(probes.chatgpt)}`);
}
