import { AIError } from "../errors";
import type { AIProvider, AIProviderFactoryContext } from "../provider";
import type {
  AICompletionRequest,
  AICompletionResponse,
  AIMessage,
} from "../types";
import { estimateCostUsd } from "../usage";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_MAX_OUTPUT_TOKENS,
  MAX_TIMEOUT_MS,
  validateProviderBaseUrl,
} from "../config";
import { isLoopbackHostname } from "@/lib/security/host-validation";

const MAX_SUCCESS_RESPONSE_BYTES = 64 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 8 * 1024;
const MAX_OUTPUT_TEXT_CHARS = 200_000;

type OpenAIMessageContent =
  | string
  | Array<{ type?: string; text?: string }>
  | null
  | undefined;

type OpenAICompatibleChatResponse = {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: OpenAIMessageContent;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: unknown;
};

function joinBaseUrlAndPath(baseUrl: string, path: string): string {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const cleanPath = path.startsWith("/") ? path.slice(1) : path;
  return new URL(cleanPath, normalized).toString();
}

function canonicalUrl(value: string): string | null {
  try {
    return new URL(value).toString();
  } catch {
    return null;
  }
}

function isLocalhost(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Provider redirects are rejected outright; the response must come from the configured endpoint. */
function isUnexpectedProviderResponse(response: Response, endpoint: string): boolean {
  if (response.status >= 300 && response.status < 400) return true;
  const finalUrl = canonicalUrl(response.url);
  return finalUrl !== null && finalUrl !== canonicalUrl(endpoint);
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // irrelevant for safety; request is being rejected
  }
}

function redirectRejectedError(providerId: string, model: string): AIError {
  return new AIError({
    code: "AI_INVALID_RESPONSE",
    message: "AI provider returned a redirect or a response from an unexpected endpoint.",
    safeMessage: "The AI provider returned a disallowed redirect. Check the configured server endpoint.",
    providerId,
    model,
    retryable: false,
  });
}

function mapFinishReason(reason: string | null | undefined): AICompletionResponse["finishReason"] {
  switch (reason) {
    case "stop":
    case "length":
    case "content_filter":
    case "tool_calls":
      return reason;
    default:
      return "unknown";
  }
}

function messageContentToText(content: OpenAIMessageContent): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function normalizeMessages(messages: AIMessage[]): Array<{ role: AIMessage["role"]; content: string }> {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

function buildRequestBody(request: AICompletionRequest, model: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: normalizeMessages(request.messages),
  };

  if (typeof request.temperature === "number") body.temperature = request.temperature;
  if (typeof request.maxOutputTokens === "number") body.max_tokens = request.maxOutputTokens;

  if (request.responseFormat?.type === "json_schema") {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: request.responseFormat.name,
        description: request.responseFormat.description,
        schema: request.responseFormat.schema,
        strict: request.responseFormat.strict ?? true,
      },
    };
  }

  return body;
}

function sizeLimitError(providerId: string, model: string, kind: "success" | "error"): AIError {
  return new AIError({
    code: "AI_INVALID_RESPONSE",
    message: `AI provider ${kind} response exceeded the maximum allowed size.`,
    safeMessage: "The AI provider returned a response that is too large to process.",
    providerId,
    model,
    retryable: false,
  });
}

function mediaType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
}

function isJsonMediaType(type: string): boolean {
  return type === "application/json" || type.endsWith("+json");
}

function isReadableErrorMediaType(type: string): boolean {
  return type === "" || isJsonMediaType(type) || type === "text/plain";
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  providerId: string,
  model: string,
  kind: "success" | "error"
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    response.body?.cancel().catch(() => {});
    throw sizeLimitError(providerId, model, kind);
  }

  let bytesRead = 0;
  const decoder = new TextDecoder();
  const chunks: string[] = [];

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value?.byteLength ?? 0;
        if (bytesRead > maxBytes) {
          await reader.cancel().catch(() => {});
          throw sizeLimitError(providerId, model, kind);
        }
        if (value) chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
    } catch (error) {
      if (error instanceof AIError) throw error;
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new AIError({
        code: "AI_INVALID_RESPONSE",
        message: "Could not read AI provider response body.",
        safeMessage: "The AI provider returned an unreadable response.",
        providerId,
        model,
        retryable: true,
        cause: error,
      });
    }
    return chunks.join("");
  }

  // Never fall back to an unbounded arrayBuffer() read for non-standard responses.
  throw new AIError({
    code: "AI_INVALID_RESPONSE",
    message: "AI provider response body is not a bounded readable stream.",
    safeMessage: "The AI provider returned an unreadable response.",
    providerId,
    model,
    retryable: true,
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function mapTimeoutError(providerId: string, model: string, timeoutMs: number, cause: unknown): AIError {
  return new AIError({
    code: "AI_TIMEOUT",
    message: `AI request timed out after ${timeoutMs}ms.`,
    safeMessage: "The AI provider request timed out.",
    providerId,
    model,
    retryable: true,
    cause,
  });
}

function mapNetworkError(providerId: string, model: string, cause: unknown): AIError {
  return new AIError({
    code: "AI_UPSTREAM_UNAVAILABLE",
    message: "AI provider request failed before a response was received.",
    safeMessage: "The AI provider could not be reached. Check the configured base URL and network access.",
    providerId,
    model,
    retryable: true,
    cause,
  });
}

function extractUpstreamErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const error = (data as { error?: unknown }).error;
  if (typeof error === "string") return error.slice(0, 300);
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim().slice(0, 300);
  }
  return undefined;
}

async function readErrorDetail(response: Response, providerId: string, model: string): Promise<string | undefined> {
  // Never embed raw provider bodies/messages in thrown or client-visible errors.
  // Only bounded detail is inspected to classify quota vs rate-limit responses.
  const type = mediaType(response);
  if (!isReadableErrorMediaType(type)) return undefined;
  try {
    const text = await readBoundedText(response, MAX_ERROR_RESPONSE_BYTES, providerId, model, "error");
    if (!text.trim()) return undefined;
    if (isJsonMediaType(type) || text.trim().startsWith("{")) {
      try {
        return extractUpstreamErrorDetail(JSON.parse(text));
      } catch {
        return undefined;
      }
    }
    return undefined;
  } catch (error) {
    // A too-large error body should not mask the HTTP status error.
    if (error instanceof AIError && error.code === "AI_INVALID_RESPONSE") return undefined;
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function mapHttpError(status: number, detail: string | undefined, providerId: string, model: string): AIError {
  if (status === 400 || status === 404 || status === 422) {
    return new AIError({
      code: "AI_BAD_REQUEST",
      message: `AI provider rejected the request (${status}).`,
      safeMessage: `The AI provider rejected the request.${status === 404 ? " Check the configured base URL and model name." : ""}`,
      providerId,
      model,
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 401 || status === 403) {
    return new AIError({
      code: "AI_AUTH_ERROR",
      message: `AI provider authentication failed (${status}).`,
      safeMessage: "The AI provider rejected the credentials. Check the configured API key/permissions (server env only).",
      providerId,
      model,
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 429) {
    const quotaLike = /quota|insufficient|billing|credit/i.test(detail ?? "");
    return new AIError({
      code: quotaLike ? "AI_QUOTA_EXCEEDED" : "AI_RATE_LIMITED",
      message: `AI provider rate/quota limit (${status}).`,
      safeMessage: quotaLike
        ? "The AI provider quota/credits were exceeded. No automatic fallback was attempted."
        : "The AI provider rate limit was reached. No automatic fallback was attempted.",
      providerId,
      model,
      statusCode: status,
      retryable: !quotaLike,
    });
  }
  if (status >= 500) {
    return new AIError({
      code: "AI_UPSTREAM_UNAVAILABLE",
      message: `AI provider upstream error (${status}).`,
      safeMessage: "The AI provider is temporarily unavailable. Try again later.",
      providerId,
      model,
      statusCode: status,
      retryable: true,
    });
  }
  return new AIError({
    code: "AI_INTERNAL_ERROR",
    message: `Unexpected AI provider response (${status}).`,
    safeMessage: "The AI provider returned an unexpected error.",
    providerId,
    model,
    statusCode: status,
    retryable: false,
  });
}

function validTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function createOpenAICompatibleProvider(context: AIProviderFactoryContext): AIProvider {
  const baseUrl = context.baseUrl;
  if (!baseUrl) {
    throw new AIError({
      code: "AI_NOT_CONFIGURED",
      message: `Missing base URL for provider ${context.providerId}.`,
      providerId: context.providerId,
      providerKind: context.providerKind,
      retryable: false,
    });
  }
  // Enforce the same host, protocol, credential, and port rules even when a
  // provider is constructed directly (bypassing env config loading).
  const validatedBaseUrl = validateProviderBaseUrl(baseUrl, context.providerId);
  if (!Number.isInteger(context.timeoutMs) || context.timeoutMs > MAX_TIMEOUT_MS || context.timeoutMs <= 0) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `AI timeout for provider ${context.providerId} is out of bounds.`,
      safeMessage: `Invalid AI configuration: timeout must be between 1 and ${MAX_TIMEOUT_MS}ms.`,
      providerId: context.providerId,
      providerKind: context.providerKind,
      retryable: false,
    });
  }
  if (
    context.maxOutputTokens !== undefined &&
    (!Number.isInteger(context.maxOutputTokens) ||
      context.maxOutputTokens > MAX_MAX_OUTPUT_TOKENS ||
      context.maxOutputTokens <= 0)
  ) {
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message: `AI output token limit for provider ${context.providerId} is out of bounds.`,
      safeMessage: `Invalid AI configuration: output token limit must be between 1 and ${MAX_MAX_OUTPUT_TOKENS}.`,
      providerId: context.providerId,
      providerKind: context.providerKind,
      retryable: false,
    });
  }

  return {
    info: {
      id: context.providerId,
      kind: context.providerKind,
      displayName: context.displayName,
      defaultModel: context.defaultModel,
      configured: true,
      capabilities: {
        jsonSchema: true, // many compatible APIs support this; request may still fail and will be reported clearly
        plainJsonObject: true,
        streaming: false,
        toolCalling: false,
      },
    },
    capabilities: {
      jsonSchema: true,
      plainJsonObject: true,
      streaming: false,
      toolCalling: false,
    },

    async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
      const model = request.model ?? context.defaultModel;
      if (!model) {
        throw new AIError({
          code: "AI_NOT_CONFIGURED",
          message: `No model configured for provider ${context.providerId}.`,
          safeMessage: "No AI model is configured. Set AI_MODEL (or provider-specific model) before running AI extraction.",
          providerId: context.providerId,
          providerKind: context.providerKind,
          retryable: false,
        });
      }

      if (context.allowedModels && context.allowedModels.length > 0 && !context.allowedModels.includes(model)) {
        throw new AIError({
          code: "AI_MODEL_NOT_ALLOWED",
          message: `Model '${model}' is not allowed for provider '${context.providerId}'.`,
          providerId: context.providerId,
          providerKind: context.providerKind,
          model,
          retryable: false,
        });
      }

      const endpoint = joinBaseUrlAndPath(validatedBaseUrl, "chat/completions");
      const configuredMaxOutputTokens = context.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
      const requestedMaxOutputTokens = request.maxOutputTokens ?? configuredMaxOutputTokens;
      const maxOutputTokens = Math.min(requestedMaxOutputTokens, configuredMaxOutputTokens, MAX_MAX_OUTPUT_TOKENS);
      if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) {
        throw new AIError({
          code: "AI_BAD_REQUEST",
          message: "AI output token limit is invalid.",
          safeMessage: "The configured AI output limit is invalid.",
          providerId: context.providerId,
          providerKind: context.providerKind,
          model,
          retryable: false,
        });
      }
      const timeoutMs = request.timeoutMs ?? context.timeoutMs;
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new AIError({
          code: "AI_BAD_REQUEST",
          message: "AI request timeout is out of bounds.",
          safeMessage: `Invalid AI configuration: timeout must be between 1 and ${MAX_TIMEOUT_MS}ms.`,
          providerId: context.providerId,
          providerKind: context.providerKind,
          model,
          retryable: false,
        });
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      // API key is server-only and never logged. Localhost-compatible servers may not require it.
      if (context.apiKey) {
        headers.authorization = `Bearer ${context.apiKey}`;
      } else if (!isLocalhost(validatedBaseUrl)) {
        clearTimeout(timeout);
        throw new AIError({
          code: "AI_NOT_CONFIGURED",
          message: `Missing API key for non-local provider ${context.providerId}.`,
          safeMessage: "The configured AI provider is missing an API key. Set AI_API_KEY in the server environment.",
          providerId: context.providerId,
          providerKind: context.providerKind,
          model,
          retryable: false,
        });
      }

      try {
        let response: Response;
        try {
          response = await fetch(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(buildRequestBody({ ...request, maxOutputTokens }, model)),
            signal: controller.signal,
            cache: "no-store",
            // Redirects are never followed: they could resend the request body
            // and Authorization header to an attacker-controlled destination.
            redirect: "manual",
          });
        } catch (error) {
          if (isAbortError(error)) throw mapTimeoutError(context.providerId, model, timeoutMs, error);
          throw mapNetworkError(context.providerId, model, error);
        }

        if (isUnexpectedProviderResponse(response, endpoint)) {
          cancelBody(response);
          throw redirectRejectedError(context.providerId, model);
        }

        if (!response.ok) {
          let detail: string | undefined;
          try {
            detail = await readErrorDetail(response, context.providerId, model);
          } catch (error) {
            if (isAbortError(error)) throw mapTimeoutError(context.providerId, model, timeoutMs, error);
            throw error;
          }
          throw mapHttpError(response.status, detail, context.providerId, model);
        }

        if (!isJsonMediaType(mediaType(response))) {
          response.body?.cancel().catch(() => {});
          throw new AIError({
            code: "AI_INVALID_RESPONSE",
            message: "AI provider response did not have a JSON content type.",
            safeMessage: "The AI provider returned an unexpected response format.",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: true,
          });
        }

        let rawText: string;
        try {
          rawText = await readBoundedText(response, MAX_SUCCESS_RESPONSE_BYTES, context.providerId, model, "success");
        } catch (error) {
          if (isAbortError(error)) throw mapTimeoutError(context.providerId, model, timeoutMs, error);
          throw error;
        }

        let data: OpenAICompatibleChatResponse;
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Response JSON is not an object.");
          }
          data = parsed as OpenAICompatibleChatResponse;
        } catch (error) {
          throw new AIError({
            code: "AI_INVALID_RESPONSE",
            message: "AI provider returned non-JSON or malformed content.",
            safeMessage: "The AI provider returned an invalid response (malformed JSON).",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: true,
            cause: error,
          });
        }

        if (data.error) {
          throw new AIError({
            code: "AI_BAD_REQUEST",
            message: "AI provider returned an error payload.",
            safeMessage: "The AI provider returned an error for this request.",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: false,
          });
        }

        const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
        const finishReason = mapFinishReason(firstChoice?.finish_reason);
        if (finishReason === "length") {
          throw new AIError({
            code: "AI_INVALID_RESPONSE",
            message: "AI provider response was truncated at the output limit.",
            safeMessage: "The AI provider response was incomplete. Try a shorter tutorial or try again.",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: true,
          });
        }
        if (finishReason === "content_filter") {
          throw new AIError({
            code: "AI_CONTENT_FILTERED",
            message: "AI provider response was filtered.",
            safeMessage: "The AI provider could not return a result for this request.",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: false,
          });
        }

        const outputText = messageContentToText(firstChoice?.message?.content).trim();
        if (!outputText || outputText.length > MAX_OUTPUT_TEXT_CHARS) {
          throw new AIError({
            code: "AI_INVALID_RESPONSE",
            message: "AI provider response did not contain usable message text.",
            safeMessage: "The AI provider returned an invalid response (missing or oversized message text).",
            providerId: context.providerId,
            providerKind: context.providerKind,
            model,
            retryable: true,
          });
        }

        const inputTokens = validTokenCount(data.usage?.prompt_tokens);
        const outputTokens = validTokenCount(data.usage?.completion_tokens);
        const totalTokens =
          validTokenCount(data.usage?.total_tokens) ??
          (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);

        const usage = { inputTokens, outputTokens, totalTokens };
        const cost = estimateCostUsd({
          inputTokens,
          outputTokens,
          costPer1kInputUsd: context.costPer1kInputUsd,
          costPer1kOutputUsd: context.costPer1kOutputUsd,
        });

        return {
          providerId: context.providerId,
          providerKind: context.providerKind,
          model: typeof data.model === "string" && data.model ? data.model : model,
          outputText,
          finishReason,
          usage: {
            ...usage,
            ...cost,
          },
          requestId: typeof data.id === "string" ? data.id : undefined,
          warnings: [],
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
