import type { AIProvider } from "@/lib/ai/provider";
import type { AIUsageTracker } from "@/lib/ai/usage";
import type { PastedTutorialInput } from "../types";
import type {
  EvidenceQuery,
  EvidenceRecord,
  PastedStepAnalysis,
  PastedTutorialAnalysisResult,
} from "../contracts";
import { isUtf16CodePointBoundary } from "../source-span";
import {
  MAX_CONCURRENT_STEP_ANALYSES,
  MAX_EVIDENCE_SOURCES_PER_STEP,
  MAX_TOTAL_EVIDENCE_FETCHES_PER_REQUEST,
} from "../limits";
import { extractTutorialFromPastedText } from "../extraction/extract-tutorial";
import { normalizePastedExtraction } from "../ingestion/normalize-pasted-extraction";
import {
  buildEvidenceQuery,
  retrieveCuratedEvidence,
  type EvidenceFetchBudget,
} from "../evidence/retrieve";
import { decideStepVerification } from "./decision-policy";

export interface AnalyzePastedTutorialDeps {
  aiProvider?: AIProvider;
  model?: string;
  usageTracker?: AIUsageTracker;
  timeoutMs?: number;
  allowInjectedProviderForTests?: boolean;
  now?: () => string;
  /** Explicitly known current software version, if ever supplied by trusted config. Never inferred from the tutorial. */
  currentVersion?: string | null;
}

export const DEFAULT_EVIDENCE_TIMEOUT_MS = 8_000;

const EMPTY_EVIDENCE_QUERY: EvidenceQuery = {
  softwareName: null,
  tutorialVersion: null,
  task: null,
  instruction: "",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasVerifiedPastedTextProvenance(step: unknown, sourceDocument: unknown): boolean {
  if (!isRecord(step) || !isRecord(sourceDocument)) return false;

  const provenance = step.provenance;
  if (!isRecord(provenance)) return false;
  const location = provenance.location;
  if (!isRecord(location)) return false;

  const content = sourceDocument.content;
  if (
    sourceDocument.kind !== "pasted_text" ||
    !isRecord(content) ||
    content.kind !== "text" ||
    typeof content.text !== "string"
  ) {
    return false;
  }
  if (
    provenance.kind !== "pasted_text" ||
    provenance.exactMatch !== true ||
    location.located !== true ||
    step.textOrigin !== "exact_source" ||
    typeof sourceDocument.id !== "string" ||
    sourceDocument.id.length === 0 ||
    provenance.sourceDocumentId !== sourceDocument.id ||
    typeof step.originalText !== "string" ||
    step.originalText.length === 0
  ) {
    return false;
  }

  const { startOffset, endOffset } = location;
  if (typeof startOffset !== "number" || typeof endOffset !== "number") return false;
  return (
    Number.isSafeInteger(startOffset) &&
    Number.isSafeInteger(endOffset) &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= content.text.length &&
    isUtf16CodePointBoundary(content.text, startOffset) &&
    isUtf16CodePointBoundary(content.text, endOffset) &&
    content.text.slice(startOffset, endOffset) === step.originalText
  );
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  async function run(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => run()));
  return results;
}

export async function analyzePastedTutorial(
  input: PastedTutorialInput,
  deps: AnalyzePastedTutorialDeps = {}
): Promise<PastedTutorialAnalysisResult> {
  const now = deps.now ?? (() => new Date().toISOString());
  const extraction = await extractTutorialFromPastedText(input, {
    aiProvider: deps.aiProvider,
    model: deps.model,
    usageTracker: deps.usageTracker,
    timeoutMs: deps.timeoutMs,
    allowInjectedProviderForTests: deps.allowInjectedProviderForTests,
  });
  const normalized = normalizePastedExtraction(extraction, input.text);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_EVIDENCE_TIMEOUT_MS;
  const evidenceDeadline = Date.now() + timeoutMs;
  const budget: EvidenceFetchBudget = { remaining: MAX_TOTAL_EVIDENCE_FETCHES_PER_REQUEST };

  const steps = await mapWithConcurrency(
    normalized.steps,
    MAX_CONCURRENT_STEP_ANALYSES,
    async (step): Promise<PastedStepAnalysis> => {
      const hasVerifiedProvenance = hasVerifiedPastedTextProvenance(step, normalized.sourceDocument);
      const query = hasVerifiedProvenance
        ? buildEvidenceQuery({
            softwareName: normalized.software.name,
            tutorialVersion: normalized.software.versionMentioned,
            task: normalized.software.task,
            instruction: step.originalText,
          })
        : { ...EMPTY_EVIDENCE_QUERY };
      let evidence: EvidenceRecord[] = [];
      let evidenceWarnings: string[] = [];

      if (hasVerifiedProvenance) {
        try {
          const evidenceResult = await retrieveCuratedEvidence(query, {
            maxSources: MAX_EVIDENCE_SOURCES_PER_STEP,
            budget,
            deadline: evidenceDeadline,
          });
          evidence = evidenceResult.records;
          evidenceWarnings = evidenceResult.warnings;
        } catch {
          evidenceWarnings = ["Evidence retrieval failed for this step; it was not treated as outdated."];
        }
      } else {
        evidenceWarnings = [
          "Evidence retrieval was skipped because this step could not be matched exactly to the original pasted text.",
        ];
      }

      const verification = decideStepVerification(
        {
          stepId: step.id,
          instruction: step.originalText,
          softwareName: normalized.software.name,
          tutorialVersion: normalized.software.versionMentioned,
          currentVersion: deps.currentVersion ?? null,
          evidence,
        },
        now()
      );
      return {
        step,
        query,
        evidence,
        verification,
        warnings: [...step.warnings, ...evidenceWarnings, ...verification.warnings],
      };
    }
  );

  const warnings = [
    ...normalized.warnings,
    ...steps.flatMap((step) => step.warnings),
  ];
  return {
    inputKind: "pasted_text",
    sourceDocument: normalized.sourceDocument,
    software: normalized.software,
    steps,
    warnings: Array.from(new Set(warnings)),
    analyzedAt: now(),
    extractor: normalized.extractor,
  };
}
