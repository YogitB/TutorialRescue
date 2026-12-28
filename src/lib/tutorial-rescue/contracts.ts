import type { ExtractedSoftwareContext, TutorialActionType, TutorialInputKind, TutorialSourceLocation } from "./types";

export type SourceTextOrigin =
  | "exact_source"
  | "digitally_extracted"
  | "ocr_recognized"
  | "ai_interpreted"
  | "unverified_model_generated";

export type SourceKind = "pasted_text" | "pdf" | "image" | "website" | "video_url" | "video_transcript";

export interface SourceDocument {
  id: string;
  kind: SourceKind;
  sourceLabel?: string;
  title?: string;
  canonicalUrl?: string;
  submittedAt: string;
  content: SourceContent;
  metadata: SourceMetadata;
  integrity: {
    contentHash: string;
    byteLength?: number;
    parserVersion: string;
  };
  warnings: string[];
}

export type SourceContent =
  | { kind: "text"; text: string }
  | { kind: "pdf"; pages: Array<{ pageNumber: number; text?: string }> }
  | { kind: "image"; imageReference: string; width: number; height: number }
  | { kind: "website"; url: string; blocks: Array<{ id: string; text: string; heading?: string }> }
  | { kind: "video_url"; url: string; transcript?: TranscriptMetadata }
  | { kind: "video_transcript"; transcript: TranscriptMetadata };

export interface TranscriptMetadata {
  source: "user_provided" | "platform_caption" | "manual";
  captionAvailable: boolean;
  segments: Array<{ id: string; text: string; startSeconds: number; endSeconds: number }>;
}

export interface SourceMetadata {
  videoUrl?: string;
  transcriptSource?: TranscriptMetadata["source"];
  captionAvailable?: boolean;
  retrievedAt?: string;
}

export type Provenance =
  | {
      kind: "pasted_text";
      sourceDocumentId: string;
      location: TutorialSourceLocation;
      exactMatch: boolean;
    }
  | {
      kind: "pdf";
      sourceDocumentId: string;
      pageNumber: number;
      startOffset?: number;
      endOffset?: number;
      exactMatch: boolean;
    }
  | {
      kind: "image";
      sourceDocumentId: string;
      imageReference: string;
      boundingBox: { left: number; top: number; width: number; height: number };
      exactMatch: boolean;
    }
  | {
      kind: "website";
      sourceDocumentId: string;
      url: string;
      blockId?: string;
      heading?: string;
      startOffset?: number;
      endOffset?: number;
      exactMatch: boolean;
    }
  | {
      kind: "video";
      sourceDocumentId: string;
      startSeconds: number;
      endSeconds: number;
      transcriptSegmentIds: string[];
      exactMatch: boolean;
    }
  | {
      kind: "unlocated";
      sourceDocumentId: string;
      reason: string;
      exactMatch: false;
    };

export interface NormalizedTutorialStep {
  id: string;
  stepNumber: number;
  originalText: string;
  normalizedInstruction: string;
  actionType: TutorialActionType;
  textOrigin: SourceTextOrigin;
  provenance: Provenance;
  extractionConfidence: "high" | "medium" | "low";
  warnings: string[];
}

export interface NormalizedTutorial {
  sourceDocument: SourceDocument;
  software: ExtractedSoftwareContext;
  steps: NormalizedTutorialStep[];
  warnings: string[];
  extractor?: {
    providerId: string;
    providerKind: string;
    model: string;
    purpose: string;
  };
}

export interface EvidenceQuery {
  softwareName: string | null;
  tutorialVersion: string | null;
  task: string | null;
  instruction: string;
}

export type EvidenceSourceType = "official_docs" | "official_release_notes";

export interface CuratedEvidenceSource {
  id: string;
  softwareAliases: string[];
  sourceType: EvidenceSourceType;
  title: string;
  url: string;
  approvedHost: string;
  keywords: string[];
  /** Specific features/commands this source is authoritative about; required for negative relationships. */
  subjectIdentifiers?: string[];
  relationship?: EvidenceRelationship;
  softwareVersion?: string;
}

export type EvidenceRelationship =
  | "supports_current"
  | "supports_compatibility"
  | "documents_change"
  | "documents_removal"
  | "documents_deprecation"
  | "documents_rename"
  | "documents_relocation";

export interface EvidenceRecord {
  id: string;
  sourceId: string;
  url: string;
  title: string;
  sourceType: EvidenceSourceType;
  excerpt: string;
  excerptVerified: boolean;
  relationship: EvidenceRelationship;
  softwareName?: string;
  softwareVersion?: string;
  publishedAt?: string;
  retrievedAt: string;
}

export interface EvidenceTrustIndex {
  records: readonly EvidenceRecord[];
}

export interface EvidenceQueryResult {
  query: EvidenceQuery;
  records: EvidenceRecord[];
  trustedEvidenceIndex: EvidenceTrustIndex;
  warnings: string[];
}

export type VerificationStatus = "current" | "outdated" | "changed" | "unable_to_verify" | "ambiguous";

export interface VerificationInput {
  stepId: string;
  instruction: string;
  softwareName: string | null;
  tutorialVersion: string | null;
  currentVersion?: string | null;
  tutorialPublishedAt?: string | null;
  evidence: EvidenceRecord[];
}

export interface StepVerification {
  stepId: string;
  status: VerificationStatus;
  explanation: string;
  confidence: "high" | "medium" | "low";
  evidenceIds: string[];
  verifiedAt: string;
  softwareVersion?: string;
  warnings: string[];
}

export interface PastedSourceAdapterInput {
  kind: Extract<TutorialInputKind, "pasted_text">;
  text: string;
  sourceLabel?: string;
}

export interface PastedStepAnalysis {
  step: NormalizedTutorialStep;
  query: EvidenceQuery;
  evidence: EvidenceRecord[];
  verification: StepVerification;
  warnings: string[];
}

export interface PastedTutorialAnalysisResult {
  inputKind: "pasted_text";
  sourceDocument: SourceDocument;
  software: ExtractedSoftwareContext;
  steps: PastedStepAnalysis[];
  warnings: string[];
  analyzedAt: string;
  extractor?: NormalizedTutorial["extractor"];
}
