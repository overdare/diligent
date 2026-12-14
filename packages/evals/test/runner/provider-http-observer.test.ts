// @summary Provider rejection evidence is scoped to the active API, never an unrelated HTTP 400
import { expect, test } from "bun:test";
import { isProviderEndpoint } from "../../src/runner/provider-http-observer";

test.each([
  ["openai", "https://api.openai.com/v1/responses/compact"],
  ["anthropic", "https://api.anthropic.com/v1/messages?beta=true"],
  ["anthropic", "https://api.anthropic.com/v1/files"],
  ["chatgpt", "https://chatgpt.com/backend-api/codex/responses"],
  ["chatgpt", "https://chatgpt.com/backend-api/codex/images/generations"],
  ["gemini", "https://generativelanguage.googleapis.com/v1beta/models/example:streamGenerateContent?alt=sse"],
  ["zai-coding-plan", "https://api.z.ai/api/coding/paas/v4/chat/completions"],
] as const)("observes only %s requests at %s", (provider, href) => {
  const url = new URL(href);
  expect(isProviderEndpoint(provider, url)).toBe(true);
  expect(isProviderEndpoint(provider === "chatgpt" ? "anthropic" : "chatgpt", url)).toBe(false);
  url.hostname += ".example.org";
  expect(isProviderEndpoint(provider, url)).toBe(false);
});

test("the configured Vertex project and endpoint must match", () => {
  const previous = process.env.VERTEX_BASE_URL;
  process.env.VERTEX_BASE_URL = "https://vertex.example.org/projects/one/endpoints/openapi/";
  try {
    const url = new URL(`${process.env.VERTEX_BASE_URL}chat/completions`);
    expect(isProviderEndpoint("vertex", url)).toBe(true);
    url.pathname = url.pathname.replace("/one/", "/two/");
    expect(isProviderEndpoint("vertex", url)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.VERTEX_BASE_URL;
    else process.env.VERTEX_BASE_URL = previous;
  }
});
