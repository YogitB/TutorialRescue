import test from "node:test";
import assert from "node:assert/strict";

import { createPastedTextSourceDocument } from "./pasted-text-adapter";
import { normalizePastedExtraction } from "./normalize-pasted-extraction";
import type { TutorialExtractionResult } from "../types";

test("pasted adapter preserves the original text and creates a stable content hash", () => {
  const source = createPastedTextSourceDocument({ kind: "pasted_text", text: "Open VS Code." });
  assert.equal(source.content.kind, "text");
  assert.equal(source.content.text, "Open VS Code.");
  assert.match(source.integrity.contentHash, /^[a-f0-9]{64}$/);
  assert.equal(source.id, `src_${source.integrity.contentHash.slice(0, 24)}`);
});

test("pasted normalization maps exact and unlocated steps to honest provenance", () => {
  const result: TutorialExtractionResult = {
    inputKind: "pasted_text",
    software: { name: "VS Code", versionMentioned: null, platformMentioned: null, task: "open", confidence: "high", ambiguityNotes: [] },
    steps: [
      { stepNumber: 1, originalText: "Open VS Code.", normalizedInstruction: "Open VS Code.", actionType: "ui", textOrigin: "exact_source", sourceLocation: { startOffset: 0, endOffset: 13, located: true } },
      { stepNumber: 2, originalText: "Invented step.", normalizedInstruction: "Invented step.", actionType: "other", textOrigin: "unverified_model_generated", sourceLocation: { startOffset: -1, endOffset: -1, located: false } },
    ],
    warnings: [],
    extractor: { providerId: "test", providerKind: "openai-compatible", model: "test", purpose: "tutorial_extraction" },
  };
  const normalized = normalizePastedExtraction(result, "Open VS Code.");
  assert.equal(normalized.steps[0].provenance.kind, "pasted_text");
  assert.equal(normalized.steps[1].provenance.kind, "unlocated");
  assert.equal(normalized.steps[1].provenance.exactMatch, false);
  assert.ok(normalized.steps[1].warnings.some((warning) => warning.includes("not an exact source quotation")));
});

test("pasted normalization warns and marks inconsistent source signals unlocated", () => {
  const result: TutorialExtractionResult = {
    inputKind: "pasted_text",
    software: { name: "VS Code", versionMentioned: null, platformMentioned: null, task: "open", confidence: "high", ambiguityNotes: [] },
    steps: [
      {
        stepNumber: 1,
        originalText: "Open VS Code.",
        normalizedInstruction: "Open VS Code.",
        actionType: "ui",
        textOrigin: "exact_source",
        sourceLocation: { startOffset: 0, endOffset: 13, located: false },
      },
      {
        stepNumber: 2,
        originalText: "Open VS Code.",
        normalizedInstruction: "Open VS Code.",
        actionType: "ui",
        textOrigin: "unverified_model_generated",
        sourceLocation: { startOffset: 0, endOffset: 13, located: true },
      },
      {
        stepNumber: 3,
        originalText: "Invented instruction.",
        normalizedInstruction: "Invented instruction.",
        actionType: "other",
        textOrigin: "exact_source",
        sourceLocation: { startOffset: 0, endOffset: 13, located: true },
      },
    ],
    warnings: [],
    extractor: { providerId: "test", providerKind: "openai-compatible", model: "test", purpose: "tutorial_extraction" },
  };
  const normalized = normalizePastedExtraction(result, "Open VS Code.");

  assert.equal(normalized.steps.every((step) => step.provenance.kind === "unlocated"), true);
  assert.equal(normalized.steps.every((step) => step.warnings.some((warning) => warning.includes("not an exact source quotation"))), true);
});

test("pasted normalization rejects surrogate-splitting spans and accepts a complete character", () => {
  const text = "😀x";
  const result: TutorialExtractionResult = {
    inputKind: "pasted_text",
    software: { name: "VS Code", versionMentioned: null, platformMentioned: null, task: "open", confidence: "high", ambiguityNotes: [] },
    steps: [
      {
        stepNumber: 1,
        originalText: "\ude00",
        normalizedInstruction: "\ude00",
        actionType: "other",
        textOrigin: "exact_source",
        sourceLocation: { startOffset: 1, endOffset: 2, located: true },
      },
      {
        stepNumber: 2,
        originalText: "\ud83d",
        normalizedInstruction: "\ud83d",
        actionType: "other",
        textOrigin: "exact_source",
        sourceLocation: { startOffset: 0, endOffset: 1, located: true },
      },
      {
        stepNumber: 3,
        originalText: "😀",
        normalizedInstruction: "😀",
        actionType: "other",
        textOrigin: "exact_source",
        sourceLocation: { startOffset: 0, endOffset: 2, located: true },
      },
    ],
    warnings: [],
    extractor: { providerId: "test", providerKind: "openai-compatible", model: "test", purpose: "tutorial_extraction" },
  };
  const normalized = normalizePastedExtraction(result, text);

  assert.deepEqual(normalized.steps.map((step) => step.provenance.kind), [
    "unlocated",
    "unlocated",
    "pasted_text",
  ]);
  assert.ok(normalized.steps[0].warnings.length > 0);
  assert.ok(normalized.steps[1].warnings.length > 0);
  assert.deepEqual(normalized.steps[2].warnings, []);
});
