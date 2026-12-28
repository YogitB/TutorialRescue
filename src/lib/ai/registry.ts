import { getAIConfig, getConfiguredProvider, assertModelAllowed, type AIProviderConfigEntry } from "./config";
import { AIError } from "./errors";
import type { AIProvider, AIProviderFactory } from "./provider";
import { createOpenAICompatibleProvider } from "./providers/openai-compatible";
import type { AIProviderKind } from "./types";

const FACTORIES: Record<AIProviderKind, AIProviderFactory> = {
  "openai-compatible": createOpenAICompatibleProvider,
};

export interface AIProviderSelectionOptions {
  providerId?: string;
  model?: string;
  purpose?: string;
}

export interface SelectedAIProvider {
  provider: AIProvider;
  config: AIProviderConfigEntry;
  model: string;
  maxOutputTokens: number;
}

export function createAIProvider(entry: AIProviderConfigEntry): AIProvider {
  const factory = FACTORIES[entry.kind];
  if (!factory) {
    throw new AIError({
      code: "AI_PROVIDER_UNKNOWN",
      message: `No factory registered for provider kind '${entry.kind}'.`,
      safeMessage: "The configured AI provider kind is not supported by this build.",
      providerId: entry.id,
      retryable: false,
    });
  }

  return factory({
    providerId: entry.id,
    providerKind: entry.kind,
    displayName: entry.displayName,
    baseUrl: entry.baseUrl,
    apiKey: entry.apiKey,
    defaultModel: entry.defaultModel,
    allowedModels: entry.allowedModels,
    timeoutMs: entry.timeoutMs,
    maxOutputTokens: entry.maxOutputTokens,
    costPer1kInputUsd: entry.costPer1kInputUsd,
    costPer1kOutputUsd: entry.costPer1kOutputUsd,
  });
}

export function selectAIProvider(options: AIProviderSelectionOptions = {}): SelectedAIProvider {
  const config = getAIConfig();
  const entry = getConfiguredProvider(config, options.providerId);
  const model = options.model ?? entry.defaultModel;

  if (!model) {
    throw new AIError({
      code: "AI_NOT_CONFIGURED",
      message: `No model configured for provider '${entry.id}'.`,
      safeMessage:
        "No AI model is configured. Set AI_MODEL (or AI_PROVIDER_<ID>_MODEL) to an explicitly configured model.",
      providerId: entry.id,
      providerKind: entry.kind,
      retryable: false,
    });
  }

  assertModelAllowed(entry, model);
  const provider = createAIProvider(entry);
  return { provider, config: entry, model, maxOutputTokens: entry.maxOutputTokens };
}

/**
 * Returns the explicitly configured default provider.
 * Throws AI_NOT_CONFIGURED when no provider is configured.
 * Never fabricates results and never falls back to unconfigured providers.
 */
export function getDefaultAIProvider(): AIProvider {
  return selectAIProvider().provider;
}

export function getAIProviderSelection(options: AIProviderSelectionOptions = {}): SelectedAIProvider {
  return selectAIProvider(options);
}
