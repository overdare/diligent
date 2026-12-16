// @summary Caller-owned resource scopes for provider stream state: per turn and per conversation

import type { Tool } from "../tool/types";

export interface StreamTurnResource<T> {
  value: T;
  dispose: () => void | Promise<void>;
}

export interface StreamResourceScope {
  getOrCreate<T>(key: symbol, create: () => StreamTurnResource<T>): T;
  dispose(): Promise<void>;
}

/** Provider resources that live as long as one logical conversation, across user turns. */
export type StreamSessionScope = StreamResourceScope;

export interface StreamTurnScope extends StreamResourceScope {
  /** Providers append handlers as attachments become available during this turn. */
  readonly providerTools: Tool[];
  /** Non-fatal provider notices, outside the model's message history. */
  readonly onWarning?: (message: string) => void;
  readonly turnStateRef: { value: string | undefined };
  /** Conversation-lifetime scope owned by the session host; disposing the turn leaves it intact. */
  readonly session?: StreamSessionScope;
}

function createResourceScope(label: string): StreamResourceScope {
  const resources = new Map<symbol, StreamTurnResource<unknown>>();
  let disposePromise: Promise<void> | undefined;

  return {
    getOrCreate<T>(key: symbol, create: () => StreamTurnResource<T>): T {
      if (disposePromise) throw new Error(`${label} has been disposed`);
      const existing = resources.get(key);
      if (existing) return existing.value as T;
      const resource = create();
      resources.set(key, resource as StreamTurnResource<unknown>);
      return resource.value;
    },
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        const errors: unknown[] = [];
        for (const resource of [...resources.values()].reverse()) {
          try {
            await resource.dispose();
          } catch (error) {
            errors.push(error);
          }
        }
        resources.clear();
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, `Failed to dispose ${label} resources`);
      })();
      return disposePromise;
    },
  };
}

export function createStreamSessionScope(): StreamSessionScope {
  return createResourceScope("Stream session scope");
}

export function createStreamTurnScope(options: Pick<StreamTurnScope, "session" | "onWarning"> = {}): StreamTurnScope {
  const scope = createResourceScope("Stream turn scope");
  const providerTools: Tool[] = [];
  return {
    providerTools,
    turnStateRef: { value: undefined },
    session: options.session,
    onWarning: options.onWarning,
    getOrCreate: scope.getOrCreate,
    async dispose() {
      try {
        await scope.dispose();
      } finally {
        providerTools.length = 0;
      }
    },
  };
}
