import { AIError } from "@/lib/ai/errors";
import { MAX_EXTRACTED_STEPS, MAX_JSON_DEPTH, MAX_JSON_PROPERTIES } from "../limits";
import type {
  ExtractedSoftwareContext,
  ExtractedTutorialStep,
  ExtractionConfidence,
  TutorialActionType,
  TutorialSourceLocation,
} from "../types";
import { isUtf16CodePointBoundary } from "../source-span";

interface RawExtractionPayload {
  software?: unknown;
  steps?: unknown;
  warnings?: unknown;
}

interface RawSoftware {
  name?: unknown;
  versionMentioned?: unknown;
  platformMentioned?: unknown;
  task?: unknown;
  confidence?: unknown;
  ambiguityNotes?: unknown;
}

interface RawStep {
  stepNumber?: unknown;
  originalText?: unknown;
  normalizedInstruction?: unknown;
  actionType?: unknown;
  sourceStartOffset?: unknown;
  sourceEndOffset?: unknown;
}

export interface ParsedTutorialExtraction {
  software: ExtractedSoftwareContext;
  steps: ExtractedTutorialStep[];
  warnings: string[];
}

const ALLOWED_CONFIDENCE = new Set<ExtractionConfidence>(["high", "medium", "low"]);
const ALLOWED_ACTION_TYPES = new Set<TutorialActionType>([
  "ui",
  "command",
  "config",
  "install",
  "concept",
  "other",
]);

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AIError({
      code: "AI_INVALID_RESPONSE",
      message: `${label} must be an object.`,
      retryable: true,
    });
  }
  return value as Record<string, unknown>;
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

function asConfidence(value: unknown): ExtractionConfidence {
  return typeof value === "string" && ALLOWED_CONFIDENCE.has(value as ExtractionConfidence)
    ? (value as ExtractionConfidence)
    : "low";
}

function asActionType(value: unknown): TutorialActionType {
  return typeof value === "string" && ALLOWED_ACTION_TYPES.has(value as TutorialActionType)
    ? (value as TutorialActionType)
    : "other";
}

function clampOffset(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, Math.trunc(value)), max);
}

function parseSourceOffset(value: unknown, max: number): number | null {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  ) {
    return null;
  }
  return value;
}

function computeLineLocation(sourceText: string, startOffset: number, endOffset: number): Pick<TutorialSourceLocation, "lineStart" | "lineEnd"> {
  const start = clampOffset(startOffset, sourceText.length);
  const end = clampOffset(endOffset, sourceText.length);
  const lineStart = sourceText.slice(0, start).split(/\r?\n/).length;
  const lineEnd = sourceText.slice(0, end).split(/\r?\n/).length;
  return { lineStart, lineEnd };
}

function normalizeForMatch(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function findTextSpan(
  sourceText: string,
  needle: string,
  fromIndex: number
): { start: number; end: number; matchedText: string } | null {
  const exactNeedle = needle.trim();
  if (!exactNeedle) return null;

  const findBoundarySafeSpan = (startAt: number) => {
    let start = sourceText.indexOf(exactNeedle, startAt);
    while (start >= 0) {
      const end = start + exactNeedle.length;
      if (
        isUtf16CodePointBoundary(sourceText, start) &&
        isUtf16CodePointBoundary(sourceText, end)
      ) {
        return {
          start,
          end,
          matchedText: sourceText.slice(start, end),
        };
      }
      start = sourceText.indexOf(exactNeedle, start + 1);
    }
    return null;
  };

  return findBoundarySafeSpan(fromIndex);
}

const FORBIDDEN_VERDICT_KEYS = [
  "outdated",
  "isoutdated",
  "current",
  "iscurrent",
  "verdict",
  "verified",
  "evidence",
  "correctness",
  "status",
];

function complexityError(): AIError {
  return new AIError({
    code: "AI_INVALID_RESPONSE",
    message: "Extraction response exceeded the safe nesting or property limit.",
    safeMessage: "The AI provider returned an overly complex response that could not be processed safely.",
    retryable: false,
  });
}

/**
 * Iterative inspection with explicit depth and property caps. Extremely nested
 * model output is rejected safely instead of overflowing the call stack.
 */
function assertNoVerdictFields(value: unknown, label: string): void {
  const stack: Array<{ value: unknown; label: string; depth: number }> = [
    { value, label, depth: 0 },
  ];
  let inspectedProperties = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!current.value || typeof current.value !== "object") continue;
    if (current.depth > MAX_JSON_DEPTH) throw complexityError();

    if (Array.isArray(current.value)) {
      for (let index = 0; index < current.value.length; index += 1) {
        inspectedProperties += 1;
        if (inspectedProperties > MAX_JSON_PROPERTIES) throw complexityError();
        stack.push({ value: current.value[index], label: `${current.label}[${index}]`, depth: current.depth + 1 });
      }
      continue;
    }

    for (const [key, nested] of Object.entries(current.value as Record<string, unknown>)) {
      inspectedProperties += 1;
      if (inspectedProperties > MAX_JSON_PROPERTIES) throw complexityError();
      if (FORBIDDEN_VERDICT_KEYS.includes(key.toLowerCase())) {
        throw new AIError({
          code: "AI_INVALID_RESPONSE",
          message: `${current.label} contains a disallowed verification/verdict field: ${key}.`,
          safeMessage: "The AI provider returned an invalid extraction response (unexpected verification fields).",
          retryable: true,
        });
      }
      stack.push({ value: nested, label: `${current.label}.${key}`, depth: current.depth + 1 });
    }
  }
}

function parseSoftware(value: unknown): ExtractedSoftwareContext {
  const raw = asObject(value ?? {}, "software") as RawSoftware;
  const ambiguityNotes = asStringArray(raw.ambiguityNotes);
  const name = asNullableString(raw.name);
  const task = asNullableString(raw.task);

  if (!name) {
    ambiguityNotes.push("Software name was not clearly identified from the pasted tutorial.");
  }
  if (!task) {
    ambiguityNotes.push("The tutorial task/goal was not clearly identified.");
  }

  return {
    name,
    versionMentioned: asNullableString(raw.versionMentioned),
    platformMentioned: asNullableString(raw.platformMentioned),
    task,
    confidence: asConfidence(raw.confidence),
    ambiguityNotes: Array.from(new Set(ambiguityNotes)),
  };
}

function parseSteps(value: unknown, sourceText: string): { steps: ExtractedTutorialStep[]; warnings: string[] } {
  if (!Array.isArray(value)) {
    throw new AIError({
      code: "AI_INVALID_RESPONSE",
      message: "steps must be an array.",
      retryable: true,
    });
  }

  const steps: ExtractedTutorialStep[] = [];
  const warnings: string[] = [];
  let searchFrom = 0;

  value.forEach((item, index) => {
    const raw = asObject(item, `steps[${index}]`) as RawStep;
    const modelOriginalText = typeof raw.originalText === "string" ? raw.originalText : "";
    const originalTextTrimmed = modelOriginalText.trim();
    const normalizedInstruction =
      typeof raw.normalizedInstruction === "string" && raw.normalizedInstruction.trim()
        ? raw.normalizedInstruction.trim()
        : originalTextTrimmed;

    if (!originalTextTrimmed) {
      throw new AIError({
        code: "AI_INVALID_RESPONSE",
        message: `Step ${index + 1} is missing originalText.`,
        retryable: true,
      });
    }

    const parsedStartOffset = parseSourceOffset(raw.sourceStartOffset, sourceText.length);
    const parsedEndOffset = parseSourceOffset(raw.sourceEndOffset, sourceText.length);
    const hasStart = parsedStartOffset !== null;
    const hasEnd = parsedEndOffset !== null;
    let startOffset = parsedStartOffset ?? -1;
    let endOffset = parsedEndOffset ?? -1;
    let located = false;
    let exactSourceSlice = "";

    // Accept model offsets only when the exact source span equals the model's claimed text.
    if (
      hasStart &&
      hasEnd &&
      startOffset >= 0 &&
      endOffset >= startOffset &&
      endOffset <= sourceText.length &&
      isUtf16CodePointBoundary(sourceText, startOffset) &&
      isUtf16CodePointBoundary(sourceText, endOffset)
    ) {
      const slice = sourceText.slice(startOffset, endOffset);
      if (
        slice.length > 0 &&
        slice === originalTextTrimmed
      ) {
        located = true;
        exactSourceSlice = slice;
      }
    }

    // Fallback: locate exact claimed text in the actual source. We only mark as located when we find it.
    if (!located) {
      const found = findTextSpan(sourceText, originalTextTrimmed, searchFrom);
      if (found) {
        startOffset = found.start;
        endOffset = found.end;
        exactSourceSlice = found.matchedText;
        located = true;
      }
    }

    if (!located) {
      // Honest fallback: do not fabricate a source span and do not present model text as an exact excerpt.
      startOffset = -1;
      endOffset = -1;
      warnings.push(
        `Step ${index + 1} could not be located exactly in the original pasted text; provenance is unavailable and its text is unverified model-reported text, not an exact source excerpt.`
      );
    }

    if (located && endOffset > searchFrom) searchFrom = endOffset;

    const sourceLocation: TutorialSourceLocation = located
      ? {
          startOffset,
          endOffset,
          located: true,
          ...computeLineLocation(sourceText, startOffset, endOffset),
        }
      : {
          startOffset: -1,
          endOffset: -1,
          located: false,
        };

    const stepNumber =
      typeof raw.stepNumber === "number" && Number.isInteger(raw.stepNumber) && raw.stepNumber > 0
        ? raw.stepNumber
        : index + 1;

    // Never present model-generated text as an exact original source excerpt.
    // When located, use the exact source slice. When not located, keep the model text as an unverified claim.
    const originalText = located ? exactSourceSlice : originalTextTrimmed;

    steps.push({
      stepNumber,
      originalText,
      normalizedInstruction,
      actionType: asActionType(raw.actionType),
      sourceLocation,
      textOrigin: located ? "exact_source" : "unverified_model_generated",
    });
  });

  // Ensure stable ordering and sequential numbering.
  steps.sort((a, b) => {
    const aOffset = a.sourceLocation.located ? a.sourceLocation.startOffset : Number.MAX_SAFE_INTEGER;
    const bOffset = b.sourceLocation.located ? b.sourceLocation.startOffset : Number.MAX_SAFE_INTEGER;
    return a.stepNumber - b.stepNumber || aOffset - bOffset;
  });

  const renumbered = steps.map((step, index) => ({ ...step, stepNumber: index + 1 }));

  // Deduplicate exact duplicates (same located span or same unlocated normalized text + action).
  const seen = new Set<string>();
  const deduped: ExtractedTutorialStep[] = [];
  for (const step of renumbered) {
    const key = step.sourceLocation.located
      ? `loc:${step.sourceLocation.startOffset}:${step.sourceLocation.endOffset}:${normalizeForMatch(step.originalText).toLowerCase()}`
      : `unloc:${normalizeForMatch(step.originalText).toLowerCase()}:${step.actionType}`;
    if (seen.has(key)) {
      warnings.push(`Duplicate extracted step was removed (${step.originalText.slice(0, 60)}).`);
      continue;
    }
    seen.add(key);
    deduped.push(step);
  }

  const bounded = deduped.slice(0, MAX_EXTRACTED_STEPS);
  if (deduped.length > bounded.length) {
    warnings.push(
      `Only the first ${MAX_EXTRACTED_STEPS} steps were retained because of the server-side extraction step limit.`
    );
  }

  return {
    steps: bounded.map((step, index) => ({ ...step, stepNumber: index + 1 })),
    warnings,
  };
}

export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new AIError({
      code: "AI_INVALID_RESPONSE",
      message: "AI provider returned an empty response.",
      retryable: true,
    });
  }

  const candidates = [trimmed];
  // Strip a single markdown code fence if present.
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  // Last-resort recovery for short surrounding prose.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try next candidate
    }
  }

  throw new AIError({
    code: "AI_INVALID_RESPONSE",
    message: "AI provider returned malformed JSON.",
    safeMessage: "The AI provider returned an invalid extraction response (malformed JSON).",
    retryable: true,
  });
}

export function parseTutorialExtractionResponse(
  responseText: string,
  sourceText: string
): ParsedTutorialExtraction {
  const parsed = asObject(extractJsonObject(responseText), "response") as RawExtractionPayload;
  assertNoVerdictFields(parsed, "response");
  const software = parseSoftware(parsed.software);
  const { steps, warnings: stepWarnings } = parseSteps(parsed.steps, sourceText);
  const warnings = [...asStringArray(parsed.warnings), ...stepWarnings];

  if (steps.length === 0) {
    warnings.push("No actionable steps were extracted from the pasted tutorial.");
  }

  return {
    software,
    steps,
    warnings: Array.from(new Set(warnings)),
  };
}
