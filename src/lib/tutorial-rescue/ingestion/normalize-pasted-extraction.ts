import type { TutorialExtractionResult } from "../types";
import type { NormalizedTutorial } from "../contracts";
import { isUtf16CodePointBoundary } from "../source-span";
import { createPastedTextSourceDocument } from "./pasted-text-adapter";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesExactSourceText(
  sourceLocation: unknown,
  textOrigin: unknown,
  originalText: unknown,
  sourceText: string,
): boolean {
  if (!isRecord(sourceLocation) || sourceLocation.located !== true || textOrigin !== "exact_source") {
    return false;
  }
  if (typeof originalText !== "string" || originalText.length === 0) return false;

  const { startOffset, endOffset } = sourceLocation;
  return (
    typeof startOffset === "number" &&
    typeof endOffset === "number" &&
    Number.isSafeInteger(startOffset) &&
    Number.isSafeInteger(endOffset) &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= sourceText.length &&
    isUtf16CodePointBoundary(sourceText, startOffset) &&
    isUtf16CodePointBoundary(sourceText, endOffset) &&
    sourceText.slice(startOffset, endOffset) === originalText
  );
}

export function normalizePastedExtraction(result: TutorialExtractionResult, sourceText: string): NormalizedTutorial {
  const sourceDocument = createPastedTextSourceDocument({
    kind: "pasted_text",
    text: sourceText,
    ...(result.sourceLabel === undefined ? {} : { sourceLabel: result.sourceLabel }),
  });

  return {
    sourceDocument,
    software: result.software,
    steps: result.steps.map((step, index) => {
      const hasExactSourceText = matchesExactSourceText(
        step.sourceLocation,
        step.textOrigin,
        step.originalText,
        sourceText,
      );

      return {
        id: `${sourceDocument.id}:step-${index + 1}`,
        stepNumber: step.stepNumber,
        originalText: step.originalText,
        normalizedInstruction: step.normalizedInstruction,
        actionType: step.actionType,
        textOrigin: step.textOrigin,
        provenance: hasExactSourceText
          ? {
              kind: "pasted_text" as const,
              sourceDocumentId: sourceDocument.id,
              location: step.sourceLocation,
              exactMatch: true,
            }
          : {
              kind: "unlocated" as const,
              sourceDocumentId: sourceDocument.id,
              reason: "The extracted text was not found exactly in the original pasted source.",
              exactMatch: false as const,
            },
        extractionConfidence: result.software.confidence,
        warnings: hasExactSourceText ? [] : ["This step is not an exact source quotation."],
      };
    }),
    warnings: result.warnings,
    extractor: result.extractor,
  };
}
