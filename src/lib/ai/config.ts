import { AIError } from "./errors";
import { isBlockedHostname, isLoopbackHostname } from "@/lib/security/host-validation";
import type { AIProviderKind } from "./types";

export interface AIProviderConfigEntry {
  id: string;
  kind: AIProviderKind;
  enabled: boolean;
  displayName: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  allowedModels?: string[];
  timeoutMs: number;
  maxOutputTokens: number;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
}

export interface AIConfig {
  defaultProviderId?: string;
  providers: AIProviderConfigEntry[];
  defaultTimeoutMs: number;
  maxOutputTokensDefault: number;
}

export interface ResolvedAIConfig extends AIConfig {
  providersById: Record<string, AIProviderConfigEntry>;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1200;
/** Defensible upper bounds; local limits are not a global rate limit or spending cap. */
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_MAX_OUTPUT_TOKENS = 8_000;
const SUPPORTED_KINDS: AIProviderKind[] = ["openai-compatible"];

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseBoundedPositiveInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max: number
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `${name} must be a positive integer no greater than ${max}.`,
      safeMessage: `Invalid AI configuration: ${name} must be a positive integer no greater than ${max}.`,
      retryable: false,
    });
  }
  return parsed;
}

function parseNonNegativeNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `${name} must be a non-negative number.`,
      safeMessage: `Invalid AI configuration: ${name} must be a non-negative number.`,
      retryable: false,
    });
  }
  return parsed;
}

function parseBoolean(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new AIError({
    code: "AI_BAD_REQUEST",
    message: `${name} must be true/false or 1/0.`,
    safeMessage: `Invalid AI configuration: ${name} must be true, false, 1, or 0.`,
    retryable: false,
  });
}

function parseCsv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

function normalizeProviderId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "-").replace(/^-+|-+$/g, "");
  if (!normalized) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: "Provider ID is empty after normalization.",
      safeMessage: "Invalid AI configuration: provider ID must contain letters or numbers.",
      retryable: false,
    });
  }
  return normalized;
}

function parseKind(value: string | undefined): AIProviderKind {
  const kind = (value ?? "openai-compatible").toLowerCase();
  if (kind === "openai-compatible" || kind === "openai_compatible" || kind === "openai") {
    return "openai-compatible";
  }
  throw new AIError({
    code: "AI_PROVIDER_UNKNOWN",
    message: `Unsupported AI provider kind: ${value ?? "(empty)"}.`,
    safeMessage:
      "Unsupported AI provider kind. Supported kinds: openai-compatible. (Other providers can be added later; none are configured in this build.)",
    retryable: false,
  });
}

/**
 * Shared validation for configured provider base URLs. Enforces HTTPS (except
 * loopback for local development), non-blocked hosts, no credentials, and no
 * non-standard remote ports. This is a string-level check, not DNS pinning.
 */
export function validateProviderBaseUrl(baseUrl: string, providerId: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `Invalid AI_BASE_URL for provider ${providerId}.`,
      safeMessage: `Invalid AI configuration: base URL for provider "${providerId}" is not a valid URL.`,
      retryable: false,
    });
  }

  if (url.username || url.password) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `AI base URL for provider ${providerId} must not include credentials.`,
      safeMessage: `Invalid AI configuration: provider "${providerId}" base URL must not include embedded credentials.`,
      retryable: false,
    });
  }

  const protocol = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase();
  const loopback = isLoopbackHostname(host);
  // Local loopback is the only allowed exception, and only through the explicit
  // protocol rules below (https:// or local-development http://).
  if (isBlockedHostname(host) && !loopback) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `Blocked AI base URL host for provider ${providerId}.`,
      safeMessage: `Invalid AI configuration: provider "${providerId}" base URL host is not allowed. Use an official public https:// endpoint (or localhost for local development).`,
      retryable: false,
    });
  }

  if (!loopback && url.port && url.port !== "443") {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `Non-standard AI base URL port for provider ${providerId}.`,
      safeMessage: `Invalid AI configuration: provider "${providerId}" must use the default HTTPS port (443). Only loopback endpoints may use a custom port.`,
      retryable: false,
    });
  }

  if (protocol === "https:") return url.toString().replace(/\/$/, "");
  if (protocol === "http:" && loopback) return url.toString().replace(/\/$/, "");

  throw new AIError({
    code: "AI_BAD_REQUEST",
    message: `Insecure or invalid AI base URL for provider ${providerId}.`,
    safeMessage:
      `Invalid AI configuration: provider "${providerId}" must use an https:// base URL (http:// is allowed only for localhost/loopback during local development).`,
    retryable: false,
  });
}

const SIMPLE_ENV_KEYS = [
  "AI_PROVIDER",
  "AI_PROVIDER_KIND",
  "AI_BASE_URL",
  "AI_API_KEY",
  "AI_MODEL",
  "AI_DEFAULT_PROVIDER",
  "AI_FALLBACK_PROVIDERS",
  "AI_ALLOWED_MODELS",
  "AI_TIMEOUT_MS",
  "AI_MAX_OUTPUT_TOKENS",
  "AI_COST_PER_1K_INPUT_USD",
  "AI_COST_PER_1K_OUTPUT_USD",
] as const;

function hasAnyProviderEnv(env: NodeJS.ProcessEnv): boolean {
  if (SIMPLE_ENV_KEYS.some((k) => !!readEnv(env, k))) return true;
  return Object.keys(env).some((k) => k.startsWith("AI_PROVIDER_") && !!readEnv(env, k));
}

function collectProviderIds(env: NodeJS.ProcessEnv): string[] {
  const ids = new Set<string>();
  const defaultId = readEnv(env, "AI_DEFAULT_PROVIDER");
  if (defaultId) ids.add(normalizeProviderId(defaultId));

  // Simple (single-provider) env uses the reserved provider ID "default".
  // AI_PROVIDER is an alias for AI_PROVIDER_KIND (provider kind), not an arbitrary provider ID.
  const simpleKind = readEnv(env, "AI_PROVIDER_KIND") ?? readEnv(env, "AI_PROVIDER");
  const simpleBase = readEnv(env, "AI_BASE_URL");
  const simpleModel = readEnv(env, "AI_MODEL");
  const simpleKey = readEnv(env, "AI_API_KEY");
  if (simpleKind || simpleBase || simpleModel || simpleKey) ids.add("default");

  for (const key of Object.keys(env)) {
    const match = key.match(
      /^AI_PROVIDER_([A-Z0-9-]+)_(KIND|BASE_URL|API_KEY|MODEL|ENABLED|DISPLAY_NAME|ALLOWED_MODELS|TIMEOUT_MS|MAX_OUTPUT_TOKENS|COST_PER_1K_INPUT_USD|COST_PER_1K_OUTPUT_USD)$/
    );
    if (match && !!readEnv(env, key)) ids.add(normalizeProviderId(match[1]));
  }

  return Array.from(ids);
}

function readProviderEntry(
  env: NodeJS.ProcessEnv,
  id: string,
  defaults: { timeoutMs: number; maxOutputTokens: number }
): AIProviderConfigEntry | null {
  const upper = id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const prefix = `AI_PROVIDER_${upper}_`;
  const hasPrefixed = Object.keys(env).some((k) => k.startsWith(prefix) && !!readEnv(env, k));
  const isDefault = id === "default";

  const kindRaw =
    readEnv(env, `${prefix}KIND`) ??
    (isDefault ? (readEnv(env, "AI_PROVIDER_KIND") ?? readEnv(env, "AI_PROVIDER")) : undefined);
  const baseUrlRaw = readEnv(env, `${prefix}BASE_URL`) ?? (isDefault ? readEnv(env, "AI_BASE_URL") : undefined);
  const apiKey = readEnv(env, `${prefix}API_KEY`) ?? (isDefault ? readEnv(env, "AI_API_KEY") : undefined);
  const model = readEnv(env, `${prefix}MODEL`) ?? (isDefault ? readEnv(env, "AI_MODEL") : undefined);
  const enabledRaw = readEnv(env, `${prefix}ENABLED`);
  const displayName =
    readEnv(env, `${prefix}DISPLAY_NAME`) ?? (isDefault ? "Configured AI provider" : `AI provider (${id})`);
  const allowedModels = parseCsv(
    readEnv(env, `${prefix}ALLOWED_MODELS`) ?? (isDefault ? readEnv(env, "AI_ALLOWED_MODELS") : undefined)
  );
  const timeoutMs = parseBoundedPositiveInt(
    `${prefix}TIMEOUT_MS`,
    readEnv(env, `${prefix}TIMEOUT_MS`) ?? (isDefault ? readEnv(env, "AI_TIMEOUT_MS") : undefined),
    defaults.timeoutMs,
    MAX_TIMEOUT_MS
  );
  const maxOutputTokens = parseBoundedPositiveInt(
    `${prefix}MAX_OUTPUT_TOKENS`,
    readEnv(env, `${prefix}MAX_OUTPUT_TOKENS`) ?? (isDefault ? readEnv(env, "AI_MAX_OUTPUT_TOKENS") : undefined),
    defaults.maxOutputTokens,
    MAX_MAX_OUTPUT_TOKENS
  );
  const costPer1kInputUsd = parseNonNegativeNumber(
    `${prefix}COST_PER_1K_INPUT_USD`,
    readEnv(env, `${prefix}COST_PER_1K_INPUT_USD`) ??
      (isDefault ? readEnv(env, "AI_COST_PER_1K_INPUT_USD") : undefined)
  );
  const costPer1kOutputUsd = parseNonNegativeNumber(
    `${prefix}COST_PER_1K_OUTPUT_USD`,
    readEnv(env, `${prefix}COST_PER_1K_OUTPUT_USD`) ??
      (isDefault ? readEnv(env, "AI_COST_PER_1K_OUTPUT_USD") : undefined)
  );

  if (!hasPrefixed && !isDefault) return null;
  if (!hasPrefixed && isDefault && !kindRaw && !baseUrlRaw && !apiKey && !model) return null;

  const kind = parseKind(kindRaw);
  const enabled = parseBoolean(`${prefix}ENABLED`, enabledRaw, true);
  const baseUrl = baseUrlRaw ? validateProviderBaseUrl(baseUrlRaw, id) : undefined;

  if (enabled) {
    if (!baseUrl) {
      throw new AIError({
        code: "AI_NOT_CONFIGURED",
        message: `AI base URL missing for provider ${id}.`,
        safeMessage: `AI provider "${id}" is missing a base URL. Set ${isDefault ? "AI_BASE_URL" : `${prefix}BASE_URL`} to a legitimate OpenAI-compatible API endpoint (https://...).`,
        retryable: false,
      });
    }
    if (!model) {
      throw new AIError({
        code: "AI_NOT_CONFIGURED",
        message: `AI model missing for provider ${id}.`,
        safeMessage: `AI provider "${id}" is missing a model. Set ${isDefault ? "AI_MODEL" : `${prefix}MODEL`} to an explicitly approved/configured model name.`,
        retryable: false,
      });
    }
    if (!apiKey && !isLoopbackHostname(new URL(baseUrl).hostname)) {
      throw new AIError({
        code: "AI_NOT_CONFIGURED",
        message: `AI API key missing for provider ${id}.`,
        safeMessage: `AI provider "${id}" is missing an API key. Set ${isDefault ? "AI_API_KEY" : `${prefix}API_KEY`} in your server environment. Never hardcode keys.`,
        retryable: false,
      });
    }
  }

  return {
    id,
    kind,
    enabled,
    displayName,
    baseUrl,
    apiKey,
    defaultModel: model,
    allowedModels,
    timeoutMs,
    maxOutputTokens,
    costPer1kInputUsd,
    costPer1kOutputUsd,
  };
}

export function loadAIConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ResolvedAIConfig {
  const defaultTimeoutMs = parseBoundedPositiveInt(
    "AI_TIMEOUT_MS",
    readEnv(env, "AI_TIMEOUT_MS"),
    DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS
  );
  const maxOutputTokensDefault = parseBoundedPositiveInt(
    "AI_MAX_OUTPUT_TOKENS",
    readEnv(env, "AI_MAX_OUTPUT_TOKENS"),
    DEFAULT_MAX_OUTPUT_TOKENS,
    MAX_MAX_OUTPUT_TOKENS
  );

  // Explicitly reject unsupported fallback configuration rather than silently accepting it.
  if (parseCsv(readEnv(env, "AI_FALLBACK_PROVIDERS"))?.length) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: "AI_FALLBACK_PROVIDERS is configured but fallback execution is not supported.",
      safeMessage:
        "AI_FALLBACK_PROVIDERS is not supported in this build. Configure a single explicit provider (or set AI_DEFAULT_PROVIDER) and remove AI_FALLBACK_PROVIDERS to avoid ambiguous provider selection.",
      retryable: false,
    });
  }

  const providers: AIProviderConfigEntry[] = [];
  for (const id of collectProviderIds(env)) {
    const entry = readProviderEntry(env, id, { timeoutMs: defaultTimeoutMs, maxOutputTokens: maxOutputTokensDefault });
    if (entry) providers.push(entry);
  }

  const providersById = Object.fromEntries(providers.map((p) => [p.id, p])) as Record<string, AIProviderConfigEntry>;
  const configuredIds = providers.filter((p) => p.enabled).map((p) => p.id);

  const explicitDefault = readEnv(env, "AI_DEFAULT_PROVIDER");
  let defaultProviderId: string | undefined;
  if (explicitDefault) {
    const normalized = normalizeProviderId(explicitDefault);
    if (!providersById[normalized]) {
      throw new AIError({
        code: "AI_PROVIDER_UNKNOWN",
        message: `Default AI provider '${normalized}' is not configured.`,
        safeMessage: `Configured default AI provider "${normalized}" was not found. Configure it explicitly or remove AI_DEFAULT_PROVIDER.`,
        retryable: false,
      });
    }
    defaultProviderId = normalized;
  } else if (configuredIds.includes("default")) {
    defaultProviderId = "default";
  } else if (configuredIds.length === 1) {
    defaultProviderId = configuredIds[0];
  } else if (configuredIds.length > 1) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: "Multiple AI providers configured without an explicit default.",
      safeMessage:
        "Multiple AI providers are configured. Set AI_DEFAULT_PROVIDER to the explicit provider ID you want to use. Automatic fallback/selection is not supported.",
      retryable: false,
    });
  }

  if (!hasAnyProviderEnv(env)) {
    return {
      defaultProviderId: undefined,
      providers: [],
      defaultTimeoutMs,
      maxOutputTokensDefault,
      providersById,
    };
  }

  return {
    defaultProviderId,
    providers,
    defaultTimeoutMs,
    maxOutputTokensDefault,
    providersById,
  };
}

let cachedConfig: ResolvedAIConfig | null = null;

export function getAIConfig(): ResolvedAIConfig {
  if (!cachedConfig) cachedConfig = loadAIConfigFromEnv(process.env);
  return cachedConfig;
}

export function resetAIConfigCacheForTests(): void {
  cachedConfig = null;
}

export function getConfiguredProvider(config: ResolvedAIConfig, providerId?: string): AIProviderConfigEntry {
  const id = providerId ?? config.defaultProviderId;
  if (!id) {
    throw new AIError({
      code: "AI_NOT_CONFIGURED",
      message: "No AI provider configured.",
      safeMessage:
        "No AI provider is configured. To enable AI-powered extraction, set AI_PROVIDER_KIND=openai-compatible, AI_BASE_URL (official/compatible https endpoint), AI_API_KEY (server env only), and AI_MODEL. You can also use a local OpenAI-compatible server at http://localhost with an explicitly configured model. Do not use unofficial proxies or shared consumer credentials.",
      retryable: false,
    });
  }
  const provider = config.providersById[id];
  if (!provider || !provider.enabled) {
    throw new AIError({
      code: provider ? "AI_NOT_CONFIGURED" : "AI_PROVIDER_UNKNOWN",
      message: `AI provider '${id}' is not available.`,
      safeMessage: provider
        ? `AI provider "${id}" is disabled. Enable it explicitly in configuration.`
        : `AI provider "${id}" is not configured. Only explicitly configured providers can be selected.`,
      retryable: false,
    });
  }
  if (!SUPPORTED_KINDS.includes(provider.kind)) {
    throw new AIError({
      code: "AI_PROVIDER_UNKNOWN",
      message: `Unsupported AI provider kind '${provider.kind}'.`,
      safeMessage: "The configured AI provider kind is not supported by this build.",
      retryable: false,
    });
  }
  return provider;
}

export function assertModelAllowed(provider: AIProviderConfigEntry, model: string): void {
  if (provider.allowedModels && provider.allowedModels.length > 0 && !provider.allowedModels.includes(model)) {
    throw new AIError({
      code: "AI_MODEL_NOT_ALLOWED",
      message: `Model '${model}' is not allowed for provider '${provider.id}'.`,
      safeMessage: `Model "${model}" is not allowed for the configured AI provider. Choose an explicitly allowed model.`,
      providerId: provider.id,
      model,
      retryable: false,
    });
  }
}
