// @summary Codex Apps video connector: authenticated file reservation, isolated blob transfer and hosted reads.
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { OpenAIOAuthTokens } from "../../../auth/types";
import type { VideoUpload } from "../openai/video";
import { CHATGPT_CODEX_CLIENT_VERSION } from "./headers";
import { iterateChatGPTJsonSse } from "./http-sse";

const base = "https://chatgpt.com/backend-api";
const connectorId = "connector_openai_video_tool";
const inventory = z.object({
  plugins: z.array(z.object({ connector_id: z.string().nullish(), enabled: z.boolean().optional() })),
  pagination: z.object({ next_page_token: z.string().nullish() }).optional(),
});
const reservation = z.object({
  file_id: z.string().regex(/^file_[\w-]+$/),
  upload_url: z.url({ protocol: /^https$/ }),
  upload_headers: z.record(z.string(), z.string()).nullish(),
});
const content = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), mimeType: z.enum(["image/png", "image/jpeg"]), data: z.string().min(1) }),
  z.object({ type: z.literal("audio"), mimeType: z.enum(["audio/wav", "audio/mp4"]), data: z.string().min(1) }),
]);
const result = z.object({ content: z.array(content), isError: z.boolean().optional() });

export class VideoConnector {
  private session?: string;
  private requestId = 0;
  private readonly files: string[] = [];
  private readonly account: string | undefined;
  constructor(
    private readonly tokens: () => OpenAIOAuthTokens,
    private readonly model: string,
  ) {
    this.account = tokens().account_id;
  }

  private async request(path: string, init: RequestInit, signal?: AbortSignal) {
    const tokens = this.tokens();
    if (this.account !== tokens.account_id) throw new Error("Video account changed. Start a new turn.");
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${tokens.access_token}`);
    if (this.account) headers.set("ChatGPT-Account-ID", this.account);
    headers.set("originator", "diligent");
    headers.set("version", CHATGPT_CODEX_CLIENT_VERSION);
    headers.set("X-OpenAI-Product-Sku", "codex");
    if (init.body) headers.set("Content-Type", "application/json");
    const timeout = AbortSignal.timeout(init.method === "DELETE" ? 15000 : 60000);
    const response = await fetch(base + path, {
      ...init,
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Video service returned HTTP ${response.status}.`);
    }
    return response;
  }

  async available(signal?: AbortSignal) {
    if (this.tokens().account_info?.chatgpt_account_is_fedramp) return false;
    let token: string | undefined | null;
    do {
      const params = new URLSearchParams({ limit: "200", includeDisplayAssets: "false" });
      if (token) params.set("pageToken", token);
      const response = await this.request(`/ps/plugins/installed?${params}`, {}, signal);
      const page = inventory.parse(await response.json());
      const plugin = page.plugins.find((p) => p.connector_id === connectorId);
      if (plugin) return plugin.enabled === true;
      token = page.pagination?.next_page_token;
    } while (token);
    return false;
  }

  async upload(source: VideoUpload, signal?: AbortSignal) {
    try {
      const created = await this.request(
        "/files",
        {
          method: "POST",
          body: JSON.stringify({
            file_name: `clip${source.extension}`,
            file_size: source.size,
            use_case: "codex",
            codex_model: this.model,
            codex_connector_id: connectorId,
            codex_action_name: "get_metadata",
          }),
        },
        signal,
      );
      const file = reservation.parse(await created.json());
      this.files.push(file.file_id);
      // This signed URL is outside the authenticated API. It must never receive OAuth or account headers.
      const headers = new Headers(file.upload_headers ?? {});
      headers.set("Content-Length", String(source.size));
      headers.set("x-ms-blob-type", "BlockBlob");
      headers.set("x-ms-client-request-id", crypto.randomUUID());
      const timeout = AbortSignal.timeout(300_000);
      const iterator = source.data[Symbol.asyncIterator]();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel() {
          await iterator.return?.();
        },
      });
      const blob = await fetch(file.upload_url, {
        method: "PUT",
        redirect: "error",
        headers,
        body,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      await blob.body?.cancel();
      if (!blob.ok) throw new Error("Blob upload failed.");
      const deadline = AbortSignal.timeout(30_000);
      const finalizeSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
      for (;;) {
        const response = await this.request(
          `/files/${file.file_id}/uploaded`,
          { method: "POST", body: "{}" },
          finalizeSignal,
        );
        const { status } = await response.json();
        if (status === "success") return `sediment://${file.file_id}`;
        if (status !== "retry") throw new Error("Upload finalization failed.");
        await delay(250, undefined, { signal: finalizeSignal });
      }
    } catch {
      signal?.throwIfAborted();
      throw new Error("Subscription video upload failed. Check file format and Video Understanding access.");
    }
  }

  private async rpc(method: string, params: object, signal: AbortSignal) {
    const id = ++this.requestId;
    const headers = new Headers({ Accept: "application/json, text/event-stream" });
    if (this.session) headers.set("Mcp-Session-Id", this.session);
    if (method !== "initialize") headers.set("Mcp-Protocol-Version", "2025-06-18");
    const notify = method === "notifications/initialized";
    const response = await this.request(
      "/ps/mcp",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : id, method, params }),
      },
      signal,
    );
    if (method === "initialize") this.session = response.headers.get("mcp-session-id") ?? undefined;
    if (notify) {
      await response.body?.cancel();
      return;
    }
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      for await (const event of iterateChatGPTJsonSse(response.body, { signal }))
        if (event.id === id) return event.result;
    } else {
      const event = await response.json();
      if (event.id === id) return event.result;
    }
    throw new Error("No matching video service response.");
  }

  async view(args: object, signal: AbortSignal) {
    if (!this.requestId) {
      const init = await this.rpc(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "diligent", version: CHATGPT_CODEX_CLIENT_VERSION },
          capabilities: {},
        },
        signal,
      );
      if (!init) throw new Error("Video service unavailable.");
      await this.rpc("notifications/initialized", {}, signal);
    }
    const response = result.parse(
      await this.rpc(
        "tools/call",
        {
          name: "video_understanding.video_view",
          arguments: args,
          _meta: { "x-codex-turn-metadata": { model: this.model } },
        },
        signal,
      ),
    );
    if (response.isError) throw new Error("Video service could not read that interval.");
    return response.content;
  }

  async dispose() {
    // The subscription file service does not promise deletion or support the platform expiry field.
    await Promise.allSettled(
      this.files.map(async (id) => {
        const response = await this.request(`/files/${id}`, { method: "DELETE" });
        await response.body?.cancel();
      }),
    );
  }
}
