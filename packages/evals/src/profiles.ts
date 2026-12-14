// @summary Resolves default, filtered, or catalog-wide provider profiles and credentials

import {
  getDefaultModelRef,
  listModels,
  normalizeThinkingEffort,
  resolveModel,
  resolveModelSelector,
} from "@diligent/core/model-registry";
import {
  createStreamForProvider,
  type Model,
  PROVIDER_NAMES,
  type ProviderManager,
  type StreamFunction,
} from "@diligent/core/provider-contract";
import { createVertexStream } from "@diligent/core/providers/vertex";
import type { EvalCliOptions } from "./cli-options";
import type { ChatGPTEvalAuth } from "./providers/chatgpt-oauth";
import type { EvalProfile, EvalProvider } from "./task";

const EVAL_EFFORT = "medium" as const;

const API_KEY_ENV: Record<Exclude<EvalProvider, "chatgpt" | "vertex">, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  "zai-coding-plan": "ZAI_CODING_PLAN_API_KEY",
};

export const DEFAULT_PROFILES: readonly EvalProfile[] = [
  { provider: "openai", model: "gpt-6.1-terra", effort: EVAL_EFFORT },
  { provider: "anthropic", model: "claude-sonnet-5", effort: EVAL_EFFORT },
];

/** API-key providers whose whole catalog the capability matrix covers unless a provider is selected. */
export const CAPABILITY_DEFAULT_PROVIDERS: readonly EvalProvider[] = ["openai", "anthropic", "gemini"];

export function resolveSelectedProfiles(options: EvalCliOptions): EvalProfile[] {
  if (options.model) {
    if (!options.provider) return [profileForModel(resolveModelSelector(options.model))];
    return [profileForModel(resolveModel({ provider: options.provider, modelId: options.model }))];
  }

  if (!options.provider) return DEFAULT_PROFILES.map((profile) => profileForModel(resolveProfileModel(profile)));
  const configured = DEFAULT_PROFILES.find((profile) => profile.provider === options.provider);
  if (configured) return [profileForModel(resolveProfileModel(configured))];
  return [profileForModel(resolveModel(getDefaultModelRef(options.provider)))];
}

/** Every catalog model of the selected providers, or the one selected model. */
export function resolveCapabilityProfiles(options: EvalCliOptions): EvalProfile[] {
  if (options.model) return resolveSelectedProfiles(options);
  const providers = options.provider ? [options.provider] : CAPABILITY_DEFAULT_PROVIDERS;
  return providers.flatMap((provider) => listModels(provider).map(profileForModel));
}

/** Name of the first missing setting. ChatGPT uses its dedicated OAuth store. */
export function missingCredential(provider: EvalProvider, env: EvalCredentialEnv = process.env): string | undefined {
  if (provider === "chatgpt") return undefined;
  if (provider === "vertex") return ["VERTEX_ACCESS_TOKEN", "VERTEX_BASE_URL"].find((name) => !env[name]?.trim());
  const name = API_KEY_ENV[provider];
  return env[name]?.trim() ? undefined : name;
}

export function validateCredentials(profiles: readonly EvalProfile[], env: EvalCredentialEnv = process.env): void {
  for (const provider of new Set(profiles.map((profile) => profile.provider))) {
    const missing = missingCredential(provider, env);
    if (missing) throw new Error(`${missing} is required for the selected eval profiles.`);
  }
}

export function createProfileStream(
  profile: EvalProfile,
  env: EvalCredentialEnv = process.env,
  chatgptAuth?: ChatGPTEvalAuth,
): StreamFunction {
  if (profile.provider === "vertex")
    return createVertexStream(() => env.VERTEX_ACCESS_TOKEN ?? "", { baseUrl: env.VERTEX_BASE_URL?.trim() });
  if (profile.provider !== "chatgpt")
    return createStreamForProvider(profile.provider, env[API_KEY_ENV[profile.provider]]?.trim() ?? "");
  if (!chatgptAuth) throw new Error("ChatGPT eval profiles require initialized local OAuth.");
  return chatgptAuth.streamFunction;
}

/** Bind external auth or an API key for runtime paths that resolve credentials through ProviderManager. */
export function configureProfileProviderManager(
  profile: EvalProfile,
  manager: ProviderManager,
  chatgptAuth?: ChatGPTEvalAuth,
  options: { apiKeyEnv?: EvalCredentialEnv } = {},
): void {
  if (profile.provider === "vertex") {
    const env = options.apiKeyEnv;
    if (env && !missingCredential("vertex", env)) {
      const stream = createProfileStream(profile, env);
      manager.setExternalAuth("vertex", { isConfigured: () => true, getStream: () => stream });
    }
    return;
  }
  if (profile.provider !== "chatgpt") {
    const apiKey = options.apiKeyEnv?.[API_KEY_ENV[profile.provider]]?.trim();
    if (apiKey) manager.setApiKey(profile.provider, apiKey);
    return;
  }
  if (!chatgptAuth) throw new Error("ChatGPT eval profiles require initialized local OAuth.");
  chatgptAuth.bindProviderManager(manager);
}

export function resolveProfileModel(profile: EvalProfile): Model {
  return resolveModel({ provider: profile.provider, modelId: profile.model });
}

export function isEvalProvider(value: string): value is EvalProvider {
  return PROVIDER_NAMES.some((provider) => provider === value);
}

function profileForModel(model: Model): EvalProfile {
  const effort = normalizeThinkingEffort(model, EVAL_EFFORT);
  return { provider: model.provider, model: model.modelId, effort };
}

interface EvalCredentialEnv {
  [key: string]: string | undefined;
}
