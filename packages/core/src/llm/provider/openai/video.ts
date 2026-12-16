// @summary Carry approved video references on the current user message for one streamed Responses turn.
import { createLogger } from "@diligent/logging";
import OpenAI, { toStreamingFile } from "openai";
import type { Message, UserMessage } from "../../../types";
import type { StreamTurnScope } from "../../turn-scope";
import type { ModelRef } from "../../types";

export type HostedVideoInputs = ReadonlyMap<Message, readonly string[]>;

export interface VideoUpload {
  size: number;
  extension: string;
  mediaType: string;
  data: AsyncIterable<Uint8Array>;
}

export type PrepareVideo = (
  destination: string,
  upload: (file: VideoUpload) => Promise<void>,
  signal?: AbortSignal,
) => Promise<void>;

// Never serialize an upload capability, file ID or media bytes into session history. Only a fresh
// user message can carry one, and its first provider turn consumes it even on failure.
type ResolveVideo = () => PrepareVideo | undefined;
const pending = new WeakMap<UserMessage, ResolveVideo>();
const logger = createLogger({ scope: "llm:video" });
const uploadsKey = Symbol("hosted-video-inputs");

export function supportsHostedVideo(model: ModelRef): boolean {
  return (model.provider === "openai" || model.provider === "chatgpt") && model.modelId === "gpt-6.3-astra";
}

export function bindVideoInput(message: UserMessage, resolve: ResolveVideo): void {
  pending.set(message, resolve);
}

export function hasPendingVideo(message: Message): boolean {
  return message.role === "user" && pending.has(message);
}

export function takeVideoInput(message: UserMessage): PrepareVideo | undefined {
  const resolve = pending.get(message);
  if (!resolve) return;
  pending.delete(message);
  return resolve();
}

async function removeUpload(client: OpenAI, id: string, scope: StreamTurnScope) {
  const result = await client.files.delete(id, { timeout: 15_000 }).catch((error: unknown) => {
    if (error instanceof OpenAI.NotFoundError) return { deleted: true, id };
    return undefined;
  });
  if (result?.deleted && result.id === id) return;
  const message = `Could not confirm deletion of ${id}. Check the provider's file list. A one-hour expiry was requested.`;
  if (scope.onWarning) scope.onWarning(message);
  else logger.warn("video_deletion_unconfirmed", { message });
}

export async function hostedVideoInputs(
  client: OpenAI,
  messages: Message[],
  scope: StreamTurnScope,
  signal?: AbortSignal,
) {
  const state = scope.getOrCreate(uploadsKey, () => {
    const inputs = new Map<Message, string[]>();
    const work = new Map<Message, Promise<void>>();
    const ids: string[] = [];
    return {
      value: { client, inputs, work, ids },
      async dispose() {
        // A stream can be interrupted before its inner upload has settled. Delete independently of its signal.
        await Promise.allSettled(work.values());
        await Promise.all(ids.map((id) => removeUpload(client, id, scope)));
      },
    };
  });
  if (state.client !== client && (state.work.size || messages.some(hasPendingVideo)))
    throw new Error("Provider changed during video analysis. Start a new turn.");
  for (const message of messages) {
    if (message.role !== "user") continue;
    const prepare = takeVideoInput(message);
    if (prepare) {
      const task = prepare(
        new URL(client.baseURL).origin,
        async (source) => {
          signal?.throwIfAborted();
          // Expiry also covers an interrupted upload where the server never returned the file ID.
          const file = await client.files
            .create(
              {
                file: toStreamingFile(source.data, `clip${source.extension}`, { type: source.mediaType }),
                purpose: "user_data",
                expires_after: { anchor: "created_at", seconds: 3600 },
              },
              { signal },
            )
            .catch((error: unknown) => {
              signal?.throwIfAborted();
              const status = error instanceof OpenAI.APIError && error.status ? ` (HTTP ${error.status})` : "";
              throw new Error(`Video upload failed${status}.`);
            });
          if (!file.id) throw new Error("Video upload returned no file ID. Deletion could not be confirmed.");
          state.ids.push(file.id);
          const ids = state.inputs.get(message);
          if (ids) ids.push(file.id);
          else state.inputs.set(message, [file.id]);
        },
        signal,
      );
      state.work.set(message, task);
    }
    const task = state.work.get(message);
    if (task) {
      await task;
      signal?.throwIfAborted();
    }
  }
  return state.inputs;
}
