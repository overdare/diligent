// @summary Selects live ChatGPT probes from the provider directories before and after a main push
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

async function catalogIds(dir: string): Promise<string[]> {
  // Each checkout supplies its own catalog module and relative dependencies.
  const { CHATGPT_MODELS } = await import(pathToFileURL(resolve(dir, "models.ts")).href);
  return CHATGPT_MODELS.map((card: { modelId: string }) => card.modelId);
}

export async function selectChatGPTPushModels(before: string, after: string): Promise<string[]> {
  const ids = await catalogIds(after);
  const oldHeaders = Bun.file(resolve(before, "headers.ts"));
  const newHeaders = Bun.file(resolve(after, "headers.ts"));
  if (!(await oldHeaders.exists()) || !(await newHeaders.exists())) return ids;
  if ((await oldHeaders.text()) !== (await newHeaders.text())) return ids;
  const previous = new Set(await catalogIds(before));
  return ids.filter((id) => !previous.has(id));
}

if (import.meta.main) {
  const [before, after] = Bun.argv.slice(2);
  if (!before || !after) throw new Error("Expected the previous and current ChatGPT provider directories.");
  console.log(JSON.stringify(await selectChatGPTPushModels(before, after)));
}
