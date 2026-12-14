// @summary Canonical ChatGPT HTTP header names and pinned client version shared by streaming and compaction requests

export const CHATGPT_SESSION_HEADER = "session-id";

// GPT-6.3 Astra is absent with 0.167.0/0.171.0 and present with 0.177.4 in the Codex catalog.
export const CHATGPT_CODEX_CLIENT_VERSION = "0.177.4";
