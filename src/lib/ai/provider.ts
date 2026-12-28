import type {
  AICompletionRequest,
  AICompletionResponse,
  AIProviderCapabilities,
  AIProviderInfo,
} from "./types";
import type { AIProviderKind } from "./types";

export interface AIProvider {
  readonly info: AIProviderInfo;
  readonly capabilities: AIProviderCapabilities;
  complete(request: AICompletionRequest): Promise<AICompletionResponse>;
}

export interface AIProviderFactoryContext {
  providerId: string;
  providerKind: AIProviderKind;
  displayName: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  allowedModels?: string[];
  timeoutMs: number;
  maxOutputTokens?: number;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
}

export type AIProviderFactory = (context: AIProviderFactoryContext) => AIProvider;
