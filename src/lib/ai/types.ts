export type AIProviderKind = "openai-compatible";

export type AIProviderId = string;

export type AIMessageRole = "system" | "user" | "assistant";

export interface AITextMessage {
  role: AIMessageRole;
  content: string;
}

export type AIMessage = AITextMessage;

export type AIResponseFormat =
  | { type: "text" }
  | {
      type: "json_schema";
      name: string;
      description?: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };

export interface AICompletionRequest {
  /** Domain purpose for audit/usage tracking (e.g. "tutorial_extraction"). */
  purpose: string;
  messages: AIMessage[];
  /** Optional model override. Must be allowed by provider config when allowlist is set. */
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  responseFormat?: AIResponseFormat;
  /** Non-secret metadata only. Never include credentials or raw user secrets. */
  metadata?: Record<string, string | number | boolean | null>;
}

export type AIFinishReason =
  | "stop"
  | "length"
  | "content_filter"
  | "tool_calls"
  | "error"
  | "unknown";

export interface AIUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Estimated from explicitly configured rates only. */
  estimatedCostUsd?: number;
  costIsEstimated?: boolean;
}

export interface AICompletionResponse {
  providerId: AIProviderId;
  providerKind: AIProviderKind;
  model: string;
  outputText: string;
  finishReason: AIFinishReason;
  usage: AIUsage;
  requestId?: string;
  warnings?: string[];
}

export interface AIProviderCapabilities {
  jsonSchema: boolean;
  plainJsonObject: boolean;
  streaming: boolean;
  toolCalling: boolean;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface AIProviderInfo {
  id: AIProviderId;
  kind: AIProviderKind;
  displayName: string;
  defaultModel?: string;
  configured: boolean;
  capabilities: AIProviderCapabilities;
}
