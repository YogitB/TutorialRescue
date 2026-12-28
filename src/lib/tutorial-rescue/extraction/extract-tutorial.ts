import { AIError } from "@/lib/ai/errors";
import type { AIProvider } from "@/lib/ai/provider";
import { getAIProviderSelection } from "@/lib/ai/registry";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "@/lib/ai/config";
import type { AIUsageTracker } from "@/lib/ai/usage";
import { getDefaultAIUsageTracker } from "@/lib/ai/usage";
import type { PastedTutorialInput, TutorialExtractionResult } from "../types";
import { buildTutorialExtractionPrompt, TUTORIAL_EXTRACTION_JSON_SCHEMA } from "./prompt";
import { parseTutorialExtractionResponse } from "./parse-extraction";
import { parsePastedTutorialInput } from "../input";

export interface ExtractTutorialFromPastedTextDeps {
  /**
   * Provider to use. If omitted, the explicitly configured default provider is selected.
   * If no provider is configured, selection throws AI_NOT_CONFIGURED.
   */
  aiProvider?: AIProvider;
  /** Model override (must be allowed by provider config when an allowlist is configured). */
  model?: string;
  /** Optional usage tracker. Defaults to in-memory tracker. */
  usageTracker?: AIUsageTracker;
  /** Optional timeout override in milliseconds. */
  timeoutMs?: number;
  /**
   * Test-only: bypass config-based provider selection. Production callers must leave this false/undefined
   * so model/provider restrictions are enforced via explicit config selection.
   */
  allowInjectedProviderForTests?: boolean;
}

const PURPOSE = "tutorial_extraction" as const;

function validateInput(input: PastedTutorialInput): PastedTutorialInput {
  try {
    return parsePastedTutorialInput(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid pasted tutorial input.";
    throw new AIError({
      code: "AI_BAD_REQUEST",
      message,
      safeMessage: message.includes("too long")
        ? "Tutorial text is too long for this phase. Split it into smaller sections and try again."
        : message,
      retryable: false,
    });
  }
}

async function recordUsage(
  tracker: AIUsageTracker,
  event: Parameters<AIUsageTracker["record"]>[0]
): Promise<void> {
  try {
    await tracker.record(event);
  } catch {
    return;
  }
}

/**
 * Phase 1 extraction: converts pasted tutorial text into structured steps/context.
 *
 * Important boundaries:
 * - Uses the provider-independent AI interface only (no provider-specific logic here).
 * - Does NOT verify whether steps are current/outdated.
 * - Does NOT fabricate results when no provider is configured; config/selection throws AI_NOT_CONFIGURED.
 * - Never silently switches providers.
 */
export async function extractTutorialFromPastedText(
  input: PastedTutorialInput,
  deps: ExtractTutorialFromPastedTextDeps = {}
): Promise<TutorialExtractionResult> {
  const validatedInput = validateInput(input);
  const text = validatedInput.text;
  const startedAt = Date.now();
  const usageTracker = deps.usageTracker ?? getDefaultAIUsageTracker();

  let provider: AIProvider;
  let model: string;
  let maxOutputTokens: number;

  try {
    // Production path: resolve explicitly configured provider/model (enforces allowlist/config).
    // Test path: injected provider is allowed only when explicitly opted in.
    if (deps.aiProvider) {
      if (!deps.allowInjectedProviderForTests) {
        throw new AIError({
          code: "AI_BAD_REQUEST",
          message: "Injected AI provider is only allowed in explicit test mode.",
          safeMessage: "AI provider selection is managed by server configuration.",
          retryable: false,
        });
      }
      provider = deps.aiProvider;
      model = deps.model ?? deps.aiProvider.info.defaultModel ?? "";
      maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS;
    } else {
      const selection = getAIProviderSelection({ model: deps.model, purpose: PURPOSE });
      provider = selection.provider;
      model = selection.model;
      maxOutputTokens = selection.maxOutputTokens;
    }

    if (!model) {
      throw new AIError({
        code: "AI_NOT_CONFIGURED",
        message: "No AI model could be resolved for tutorial extraction.",
        safeMessage:
          "No AI model is configured. Set AI_MODEL (or provider-specific model) before running AI-powered extraction.",
        providerId: provider.info.id,
        providerKind: provider.info.kind,
        retryable: false,
      });
    }
  } catch (error) {
    const aiError = error instanceof AIError ? error : undefined;
    await recordUsage(usageTracker, {
      timestamp: new Date().toISOString(),
      purpose: PURPOSE,
      providerId: aiError?.providerId ?? "unconfigured",
      providerKind: aiError?.providerKind ?? "openai-compatible",
      model: aiError?.model ?? deps.model ?? "unknown",
      success: false,
      latencyMs: Date.now() - startedAt,
      errorCode: aiError?.code ?? "AI_INTERNAL_ERROR",
    });
    if (error instanceof AIError) throw error;
    throw new AIError({
      code: "AI_INTERNAL_ERROR",
      message: "Tutorial extraction failed before provider execution.",
      safeMessage: "Tutorial extraction could not be started.",
      retryable: false,
      cause: error,
    });
  }

  const prompt = buildTutorialExtractionPrompt(text);

  try {
    const response = await provider.complete({
      purpose: PURPOSE,
      model,
      temperature: 0,
      maxOutputTokens,
      timeoutMs: deps.timeoutMs,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      responseFormat: provider.capabilities.jsonSchema
        ? {
            type: "json_schema",
            name: "tutorial_extraction",
            description: "Structured extraction of a software tutorial into steps and context.",
            schema: TUTORIAL_EXTRACTION_JSON_SCHEMA,
            strict: true,
          }
        : { type: "text" },
      metadata: {
        phase: "phase_1_extraction",
        input_kind: input.kind,
      },
    });

    const parsed = parseTutorialExtractionResponse(response.outputText, text);

    await recordUsage(usageTracker, {
      timestamp: new Date().toISOString(),
      purpose: PURPOSE,
      providerId: response.providerId,
      providerKind: response.providerKind,
      model: response.model,
      success: true,
      latencyMs: Date.now() - startedAt,
      usage: response.usage,
      requestId: response.requestId,
    });

    return {
      inputKind: "pasted_text",
      sourceLabel: validatedInput.sourceLabel,
      software: parsed.software,
      steps: parsed.steps,
      warnings: [...parsed.warnings, ...(response.warnings ?? [])],
      extractor: {
        providerId: response.providerId,
        providerKind: response.providerKind,
        model: response.model,
        purpose: PURPOSE,
      },
    };
  } catch (error) {
    const aiError = error instanceof AIError ? error : undefined;
    try {
      await recordUsage(usageTracker, {
        timestamp: new Date().toISOString(),
        purpose: PURPOSE,
        providerId: aiError?.providerId ?? provider.info.id,
        providerKind: aiError?.providerKind ?? provider.info.kind,
        model: aiError?.model ?? model,
        success: false,
        latencyMs: Date.now() - startedAt,
        errorCode: aiError?.code ?? "AI_INTERNAL_ERROR",
      });
    } catch {
      // Usage tracking must not mask the original extraction error.
    }

    if (error instanceof AIError) throw error;
    throw new AIError({
      code: "AI_INTERNAL_ERROR",
      message: "Tutorial extraction failed unexpectedly.",
      safeMessage: "Tutorial extraction failed unexpectedly.",
      providerId: provider.info.id,
      providerKind: provider.info.kind,
      model,
      retryable: false,
      cause: error,
    });
  }
}
