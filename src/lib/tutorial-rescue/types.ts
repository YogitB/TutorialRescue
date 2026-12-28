export type TutorialInputKind = "pasted_text";

export interface PastedTutorialInput {
  kind: "pasted_text";
  text: string;
  /** Optional human label (e.g. "README snippet"); not used as evidence. */
  sourceLabel?: string;
}

export interface TutorialSourceLocation {
  /** Character offset in the original pasted text (JS string index), or -1 when unlocated. */
  startOffset: number;
  /** Exclusive character offset in the original pasted text (JS string index), or -1 when unlocated. */
  endOffset: number;
  /** Whether the offsets/text were matched to the original pasted source. */
  located: boolean;
  lineStart?: number;
  lineEnd?: number;
}

export type ExtractionConfidence = "high" | "medium" | "low";

export type ExtractedTextOrigin =
  | "exact_source"
  | "digitally_extracted"
  | "ocr_recognized"
  | "ai_interpreted"
  | "unverified_model_generated";

export interface ExtractedSoftwareContext {
  name: string | null;
  versionMentioned: string | null;
  platformMentioned: string | null;
  task: string | null;
  confidence: ExtractionConfidence;
  ambiguityNotes: string[];
}

export type TutorialActionType =
  | "ui"
  | "command"
  | "config"
  | "install"
  | "concept"
  | "other";

export interface ExtractedTutorialStep {
  stepNumber: number;
  /**
   * Exact source excerpt when sourceLocation.located is true.
   * When not located, this is the unverified model-reported text and must not be treated as a source excerpt.
   */
  originalText: string;
  /** Lightly normalized copy for downstream processing (originalText remains authoritative when located). */
  normalizedInstruction: string;
  actionType: TutorialActionType;
  sourceLocation: TutorialSourceLocation;
  textOrigin: ExtractedTextOrigin;
}

export interface TutorialExtractionResult {
  inputKind: TutorialInputKind;
  sourceLabel?: string;
  software: ExtractedSoftwareContext;
  steps: ExtractedTutorialStep[];
  warnings: string[];
  extractor: {
    providerId: string;
    providerKind: "openai-compatible";
    model: string;
    purpose: "tutorial_extraction";
  };
}
