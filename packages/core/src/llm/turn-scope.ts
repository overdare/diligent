// @summary Caller-owned resource scopes for provider stream state: per turn and per conversation

import type { Tool, ToolRegistry } from "../tool/types";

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
  /** Execution registry shared by the agent and this turn's attachment handlers. */
  readonly toolRegistry: ToolRegistry;
  readonly providerToolNames: ReadonlySet<string>;
  registerProviderTool(tool: Tool): void;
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
  const toolRegistry: ToolRegistry = new Map();
  const providerToolNames = new Set<string>();
  return {
    toolRegistry,
    providerToolNames,
    registerProviderTool(tool) {
      if (toolRegistry.has(tool.name)) throw new Error(`Provider tool conflicts with ${tool.name}`);
      toolRegistry.set(tool.name, tool);
      providerToolNames.add(tool.name);
    },
    turnStateRef: { value: undefined },
    session: options.session,
    onWarning: options.onWarning,
    getOrCreate: scope.getOrCreate,
    async dispose() {
      try {
        await scope.dispose();
      } finally {
        toolRegistry.clear();
        providerToolNames.clear();
      }
    },
  };
}
