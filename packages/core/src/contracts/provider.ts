// @summary Public provider engine contracts, manager, retry, and turn-resource boundary

export type {
  ImageBackground,
  ImageGenerationFn,
  ImageGenerationInput,
  ImageGenerationOptions,
  ImageGenerationResult,
  ImageMediaType,
} from "../llm/provider/image-generation";

export type {
  NativeCompactFn,
  NativeCompactionInput,
  NativeCompactionLookup,
  NativeCompactionResult,
  NativeCompactionSkipped,
  NativeCompactionSuccess,
  NativeCompactionUnsupported,
} from "../llm/provider/native-compaction";
export type { VideoInspectionFn, VideoMedia, VideoSource } from "../llm/provider/openai/video";
export type { ExternalProviderAuth, ProviderManagerConfig } from "../llm/provider-manager";
export {
  createStreamForProvider,
  DEFAULT_PROVIDER,
  PROVIDER_NAMES,
  ProviderManager,
} from "../llm/provider-manager";
export { getDefaultModelRef, PROVIDER_MODEL_POLICIES } from "../llm/provider-model-policy";
export type { RetryConfig } from "../llm/retry";
export { withRetry } from "../llm/retry";
export { countFittingToolSearchResults } from "../llm/tool-search-output";
export type { StreamSessionScope, StreamTurnResource, StreamTurnScope } from "../llm/turn-scope";
export { createStreamSessionScope, createStreamTurnScope } from "../llm/turn-scope";
export type {
  ClientToolSearchDefinition,
  FunctionToolDefinition,
  Model,
  ModelInfo,
  ModelRef,
  ProviderBuiltinToolDefinition,
  ProviderErrorOptions,
  ProviderEvent,
  ProviderName,
  ProviderResult,
  StreamContext,
  StreamFunction,
  StreamOptions,
  SystemSection,
  ThinkingEffort,
  ToolDefinition,
  WebToolUserLocation,
} from "../llm/types";
export {
  CLIENT_TOOL_SEARCH_NAME,
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  ProviderError,
  ProviderErrorReason,
  ProviderErrorType,
  resolveMaxTokens,
} from "../llm/types";
