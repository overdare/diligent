// @summary Observes product HTTP traffic so a provider rejection the product recovers from still surfaces in evals

import type { ProviderHttpError } from "../runtime-task";
import type { EvalProvider } from "../task";

const MAX_ERROR_BODY_BYTES = 65_536;

let installed = false;
let sink: { provider: EvalProvider; errors: ProviderHttpError[] } | undefined;

/** Exclude unrelated fixture, tool, and OAuth traffic even while a model request is in flight. */
export function isProviderEndpoint(provider: EvalProvider, url: URL): boolean {
  const endpoint = `${url.origin}${url.pathname}`;
  switch (provider) {
    case "openai": {
      const base = process.env.OPENAI_BASE_URL?.trim().replace(/\/+$/, "") || "https://api.openai.com/v1";
      return endpoint === `${base}/responses` || endpoint === "https://api.openai.com/v1/responses/compact";
    }
    case "anthropic":
      return url.origin === "https://api.anthropic.com" && /^\/v1\/(messages|files)(\/|$)/.test(url.pathname);
    case "gemini":
      return (
        url.origin === "https://generativelanguage.googleapis.com" &&
        /^\/v1(?:beta)?\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(url.pathname)
      );
    case "chatgpt":
      return (
        url.origin === "https://chatgpt.com" && /^\/backend-api\/codex\/(responses|images)(\/|$)/.test(url.pathname)
      );
    case "zai-coding-plan":
      return endpoint === "https://api.z.ai/api/coding/paas/v4/chat/completions";
    case "vertex": {
      const base = process.env.VERTEX_BASE_URL?.trim().replace(/\/+$/, "");
      return endpoint === `${base}/chat/completions`;
    }
  }
}

/**
 * Wraps `globalThis.fetch` once for the process. Install before provider clients are created, because SDK clients can
 * keep the fetch they see at construction. The wrapper only reads error responses through a clone.
 */
export function installProviderHttpObserver(): void {
  if (installed) return;
  installed = true;
  globalThis.fetch = new Proxy(globalThis.fetch, {
    async apply(target, receiver, args: Parameters<typeof fetch>) {
      const collector = sink;
      const response: Response = await Reflect.apply(target, receiver, args);
      if (response.status >= 400 && collector && collector === sink) {
        const request = args[0];
        const url = URL.parse(request instanceof Request ? request.url : request.toString());
        if (url && isProviderEndpoint(collector.provider, url))
          collector.errors.push(await describeHttpError(url, response));
      }
      return response;
    },
  });
}

/** Collects provider HTTP errors until `stop` runs. Evals run sequentially, so one collector is active at a time. */
export function collectProviderHttpErrors(provider: EvalProvider): { errors: ProviderHttpError[]; stop(): void } {
  installProviderHttpObserver();
  const errors: ProviderHttpError[] = [];
  sink = { provider, errors };
  return {
    errors,
    stop: () => {
      if (sink?.errors === errors) sink = undefined;
    },
  };
}

async function describeHttpError(url: URL, response: Response): Promise<ProviderHttpError> {
  const error: ProviderHttpError = { status: response.status, endpoint: `${url.origin}${url.pathname}` };
  const requestId = identifier(response.headers.get("x-request-id") ?? response.headers.get("request-id"));
  if (requestId) error.requestId = requestId;
  const size = Number(response.headers.get("content-length"));
  if (!(size > 0 && size <= MAX_ERROR_BODY_BYTES) || !response.headers.get("content-type")?.includes("json"))
    return error;
  const payload: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  const body = payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
  if (!body || typeof body !== "object") return error;
  let code: string | undefined;
  if ("code" in body) code = identifier(body.code);
  else if ("type" in body) code = identifier(body.type);
  const param = identifier("param" in body ? body.param : undefined);
  if (code) error.code = code;
  if (param) error.param = param;
  return error;
}

/** Keeps only short identifier-like values; error messages and bodies can echo request content. */
function identifier(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[\w.[\]-]{1,128}$/.test(value)) return undefined;
  return value;
}
