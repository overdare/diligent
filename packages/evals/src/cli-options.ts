// @summary Parses eval commands and optional provider, task, model scope, capability, seed, report, and auth options

import { MODEL_CAPABILITIES, type ModelCapability } from "./capabilities";
import { isEvalProvider } from "./profiles";
import type { EvalProvider } from "./task";

export type EvalCommand = "core" | "runtime" | "chatgpt-login";

export interface EvalCliOptions {
  command: EvalCommand;
  provider?: EvalProvider;
  task?: string;
  /** `catalog` runs the capability-tagged runtime tasks on every catalog model and reports a capability matrix. */
  models?: "default" | "catalog";
  capability?: ModelCapability | "new_model";
  model?: string;
  seed?: string;
  reportPath?: string;
  /** Never open a browser for ChatGPT OAuth; missing or rejected credentials fail the run. */
  nonInteractive?: boolean;
  /** Dedicated file-backed ChatGPT OAuth store instead of the developer's Diligent auth store. */
  chatgptAuthFile?: string;
  help: boolean;
}

const COMMANDS: readonly EvalCommand[] = ["core", "runtime", "chatgpt-login"];

export function parseCliOptions(args: string[]): EvalCliOptions {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    return { command: "core", help: true };
  }
  const command = COMMANDS.find((candidate) => candidate === args[0]);
  if (!command) {
    throw new Error(`Unknown eval command "${args[0]}". Expected ${COMMANDS.join(", ")}.`);
  }

  const options: EvalCliOptions = { command, help: false };
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    switch (arg) {
      case "--provider": {
        const value = requireValue(args, ++index, arg);
        if (!isEvalProvider(value)) throw new Error(`Invalid provider "${value}".`);
        options.provider = value;
        break;
      }
      case "--task":
        options.task = requireValue(args, ++index, arg);
        break;
      case "--capability": {
        const value = requireValue(args, ++index, arg);
        const capability = [...MODEL_CAPABILITIES, "new_model" as const].find((candidate) => candidate === value);
        if (!capability) {
          throw new Error(`Invalid capability "${value}". Expected ${MODEL_CAPABILITIES.join(", ")}, new_model.`);
        }
        options.capability = capability;
        break;
      }
      case "--models": {
        const value = requireValue(args, ++index, arg);
        if (value !== "default" && value !== "catalog")
          throw new Error(`Invalid models scope "${value}". Expected default or catalog.`);
        options.models = value;
        break;
      }
      case "--model":
        options.model = requireValue(args, ++index, arg);
        break;
      case "--seed":
        options.seed = requireValue(args, ++index, arg);
        break;
      case "--report":
        options.reportPath = requireValue(args, ++index, arg);
        break;
      case "--non-interactive":
        options.nonInteractive = true;
        break;
      case "--chatgpt-auth-file":
        options.chatgptAuthFile = requireValue(args, ++index, arg);
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown eval option "${arg}".`);
    }
  }

  const catalog = options.models === "catalog";
  if (catalog && options.command !== "runtime") throw new Error("--models catalog applies only to the runtime suite.");
  if (catalog && options.task) throw new Error("--task cannot be combined with --models catalog; use --capability.");
  if (options.capability && !catalog) throw new Error("--capability requires --models catalog.");
  if (options.capability === "new_model" && (!options.provider || !options.model))
    throw new Error("--capability new_model requires --provider and --model.");
  return options;
}

function requireValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${option}.`);
  return value;
}
