import type { AIProviderKind } from "./types";

export type AIErrorCode =
  | "AI_NOT_CONFIGURED"
  | "AI_PROVIDER_UNKNOWN"
  | "AI_MODEL_NOT_ALLOWED"
  | "AI_UNSUPPORTED_CAPABILITY"
  | "AI_BAD_REQUEST"
  | "AI_AUTH_ERROR"
  | "AI_RATE_LIMITED"
  | "AI_QUOTA_EXCEEDED"
  | "AI_TIMEOUT"
  | "AI_UPSTREAM_UNAVAILABLE"
  | "AI_INVALID_RESPONSE"
  | "AI_CONTENT_FILTERED"
  | "AI_INTERNAL_ERROR";

export interface AIErrorInit {
  code: AIErrorCode;
  message: string;
  safeMessage?: string;
  providerId?: string;
  providerKind?: AIProviderKind;
  model?: string;
  retryable?: boolean;
  statusCode?: number;
  cause?: unknown;
}

export class AIError extends Error {
  readonly name = "AIError";
  readonly code: AIErrorCode;
  readonly providerId?: string;
  readonly providerKind?: AIProviderKind;
  readonly model?: string;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly safeMessage: string;
  override readonly cause?: unknown;

  constructor(init: AIErrorInit) {
    super(init.message);
    this.code = init.code;
    this.providerId = init.providerId;
    this.providerKind = init.providerKind;
    this.model = init.model;
    this.retryable = init.retryable ?? defaultRetryable(init.code);
    this.statusCode = init.statusCode;
    this.safeMessage = init.safeMessage ?? defaultSafeMessage(init.code);
    this.cause = init.cause;
  }
}

function defaultRetryable(code: AIErrorCode): boolean {
  return (
    code === "AI_RATE_LIMITED" ||
    code === "AI_TIMEOUT" ||
    code === "AI_UPSTREAM_UNAVAILABLE"
  );
}

function defaultSafeMessage(code: AIErrorCode): string {
  switch (code) {
    case "AI_NOT_CONFIGURED":
      return "AI provider is not configured. Set AI_PROVIDER_KIND, AI_MODEL, AI_BASE_URL, and AI_API_KEY (or the equivalent AI_PROVIDER_<ID>_* variables) before running AI-powered extraction.";
    case "AI_PROVIDER_UNKNOWN":
      return "The configured AI provider is not supported.";
    case "AI_MODEL_NOT_ALLOWED":
      return "The requested AI model is not allowed by configuration.";
    case "AI_UNSUPPORTED_CAPABILITY":
      return "The configured AI provider does not support the requested capability.";
    case "AI_BAD_REQUEST":
      return "The AI request was invalid.";
    case "AI_AUTH_ERROR":
      return "The AI provider rejected the request due to an authentication or authorization error.";
    case "AI_RATE_LIMITED":
      return "The AI provider rate limit was reached. Try again later.";
    case "AI_QUOTA_EXCEEDED":
      return "The AI provider quota or usage limit was reached.";
    case "AI_TIMEOUT":
      return "The AI provider request timed out.";
    case "AI_UPSTREAM_UNAVAILABLE":
      return "The AI provider is temporarily unavailable.";
    case "AI_INVALID_RESPONSE":
      return "The AI provider returned an invalid response.";
    case "AI_CONTENT_FILTERED":
      return "The AI provider could not return a result for this request.";
    case "AI_INTERNAL_ERROR":
      return "An unexpected AI error occurred.";
  }
}

export function isAIError(error: unknown): error is AIError {
  return error instanceof AIError;
}

export function isRetryableAIError(error: unknown): boolean {
  return isAIError(error) ? error.retryable : false;
}

/** Redact common credential patterns before any safe message reaches a client response. */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|rk|api[-_]?key|token)[-_][A-Za-z0-9._~+/=-]{8,}/gi, "[redacted]")
    .replace(/(api[-_]?key|authorization|token)\s*[:=]\s*\S+/gi, "$1=[redacted]");
}

export function toSafeAIError(error: unknown): {
  code: AIErrorCode;
  message: string;
  retryable: boolean;
} {
  if (isAIError(error)) {
    return {
      code: error.code,
      message: redactSensitiveText(error.safeMessage).slice(0, 500),
      retryable: error.retryable,
    };
  }
  return {
    code: "AI_INTERNAL_ERROR",
    message: defaultSafeMessage("AI_INTERNAL_ERROR"),
    retryable: false,
  };
}

export function aiErrorCodeToHttpStatus(code: AIErrorCode): number {
  switch (code) {
    case "AI_BAD_REQUEST":
    case "AI_MODEL_NOT_ALLOWED":
    case "AI_UNSUPPORTED_CAPABILITY":
      return 400;
    case "AI_NOT_CONFIGURED":
    case "AI_UPSTREAM_UNAVAILABLE":
      return 503;
    case "AI_RATE_LIMITED":
    case "AI_QUOTA_EXCEEDED":
      return 429;
    case "AI_TIMEOUT":
      return 504;
    case "AI_PROVIDER_UNKNOWN":
    case "AI_AUTH_ERROR":
    case "AI_INVALID_RESPONSE":
    case "AI_CONTENT_FILTERED":
    case "AI_INTERNAL_ERROR":
    default:
      return 502;
  }
}

export function aiNotConfiguredError(details?: string): AIError {
  const base = defaultSafeMessage("AI_NOT_CONFIGURED");
  return new AIError({
    code: "AI_NOT_CONFIGURED",
    message: details ? `${base} ${details}` : base,
    safeMessage: details ? `${base} ${details}` : base,
    retryable: false,
  });
}
