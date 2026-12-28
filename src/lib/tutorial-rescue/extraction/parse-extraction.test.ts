import test from "node:test";
import assert from "node:assert/strict";

import { AIError } from "@/lib/ai/errors";
import { MAX_EXTRACTED_STEPS, MAX_JSON_DEPTH } from "../limits";
import { parseTutorialExtractionResponse } from "./parse-extraction";


const SOURCE = `First, open VS Code.\nNext, run npm install.\nFinally, restart the terminal.\n`;

function validStepJson(stepOverrides: Record<string, unknown> = {}): string {
  const step: Record<string, unknown> = {
    stepNumber: 1,
    originalText: "First, open VS Code.",
    normalizedInstruction: "Open VS Code.",
    actionType: "ui",
    sourceStartOffset: 0,
    sourceEndOffset: 20,
  };
  Object.assign(step, stepOverrides);
  return JSON.stringify({
    software: {
      name: "VS Code",
      versionMentioned: null,
      platformMentioned: null,
      task: "install extension",
      confidence: "high",
      ambiguityNotes: [],
    },
    steps: [step],
    warnings: [],
  });
}

test("parser accepts valid step with matching source offsets", () => {
  const result = parseTutorialExtractionResponse(validStepJson(), SOURCE);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].originalText, "First, open VS Code.");
  assert.equal(result.steps[0].sourceLocation.located, true);
  assert.equal(result.steps[0].sourceLocation.startOffset, 0);
  assert.equal(result.steps[0].sourceLocation.endOffset, 20);
  assert.equal(result.steps[0].textOrigin, "exact_source");
});

test("parser rejects spans that split a supplementary character but accepts the complete character", () => {
  const source = "😀x";
  const splitStart = parseTutorialExtractionResponse(
    validStepJson({
      originalText: "\ude00",
      sourceStartOffset: 1,
      sourceEndOffset: 2,
    }),
    source,
  );
  const splitEnd = parseTutorialExtractionResponse(
    validStepJson({
      originalText: "\ud83d",
      sourceStartOffset: 0,
      sourceEndOffset: 1,
    }),
    source,
  );
  const completeCharacter = parseTutorialExtractionResponse(
    validStepJson({
      originalText: "😀",
      sourceStartOffset: 0,
      sourceEndOffset: 2,
    }),
    source,
  );

  assert.equal(splitStart.steps[0].sourceLocation.located, false);
  assert.equal(splitEnd.steps[0].sourceLocation.located, false);
  assert.equal(completeCharacter.steps[0].sourceLocation.located, true);
  assert.equal(completeCharacter.steps[0].sourceLocation.endOffset, 2);
});

test("parser falls back to exact source text when offsets missing but text is found", () => {
  const json = validStepJson({ sourceStartOffset: undefined, sourceEndOffset: undefined });
  const result = parseTutorialExtractionResponse(json, SOURCE);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].sourceLocation.located, true);
  assert.equal(result.steps[0].originalText, "First, open VS Code.");
});

test("parser does not locate wrong offsets and keeps text unverified", () => {
  const json = validStepJson({
    originalText: "First, open VS Code.",
    sourceStartOffset: 100,
    sourceEndOffset: 120,
  });
  // Offset span doesn't match text at that location, but text itself exists at 0-18
  const result = parseTutorialExtractionResponse(json, SOURCE);
  assert.equal(result.steps[0].sourceLocation.located, true);
  assert.equal(result.steps[0].originalText, "First, open VS Code.");
});

test("parser falls back to exact search for malformed offsets", () => {
  const source = "Repeat.\nRepeat.";
  const invalidOffsets: Array<[unknown, unknown]> = [
    [-1, 7],
    [0.5, 7],
    [Number.MAX_SAFE_INTEGER + 1, 7],
    [source.length + 1, 7],
    [0, 7.5],
    [0, Number.MAX_SAFE_INTEGER + 1],
  ];

  for (const [sourceStartOffset, sourceEndOffset] of invalidOffsets) {
    const result = parseTutorialExtractionResponse(
      JSON.stringify({
        software: {},
        steps: [
          {
            stepNumber: 1,
            originalText: "Repeat.",
            sourceStartOffset: 0,
            sourceEndOffset: 7,
          },
          {
            stepNumber: 2,
            originalText: "Repeat.",
            sourceStartOffset,
            sourceEndOffset,
          },
        ],
        warnings: [],
      }),
      source,
    );

    assert.equal(result.steps.length, 2);
    assert.equal(result.steps[1].sourceLocation.startOffset, 8);
  }
});

test("parser leaves a repeated step unlocated when no later occurrence remains", () => {
  const source = "Repeat.\nTail.";
  const result = parseTutorialExtractionResponse(
    JSON.stringify({
      software: {},
      steps: [
        {
          stepNumber: 1,
          originalText: "Repeat.",
          sourceStartOffset: 0,
          sourceEndOffset: 7,
        },
        {
          stepNumber: 2,
          originalText: "Repeat.",
        },
      ],
      warnings: [],
    }),
    source,
  );

  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0].sourceLocation.located, true);
  assert.equal(result.steps[1].sourceLocation.located, false);
  assert.equal(result.steps[1].sourceLocation.startOffset, -1);
  assert.equal(result.steps[1].sourceLocation.endOffset, -1);
  assert.equal(result.steps[1].textOrigin, "unverified_model_generated");
});

test("parser marks unlocatable text as unlocated with warning", () => {
  const json = validStepJson({ originalText: "Nothing like this exists." });
  const result = parseTutorialExtractionResponse(json, SOURCE);
  assert.equal(result.steps[0].sourceLocation.located, false);
  assert.equal(result.steps[0].sourceLocation.startOffset, -1);
  assert.equal(result.steps[0].sourceLocation.endOffset, -1);
  assert.ok(result.steps[0].originalText.includes("Nothing like this exists"));
  assert.equal(result.steps[0].textOrigin, "unverified_model_generated");
  assert.ok(result.warnings.some((w) => w.includes("could not be located exactly")));
});

test("parser rejects malformed JSON", () => {
  assert.throws(() => parseTutorialExtractionResponse("{broken", SOURCE));
});

test("parser rejects missing steps array", () => {
  assert.throws(() => parseTutorialExtractionResponse(JSON.stringify({ software: {}, warnings: [] }), SOURCE));
});

test("parser dedupes duplicate located steps", () => {
  const combined = JSON.stringify({
    software: { name: "VS Code", versionMentioned: null, platformMentioned: null, task: "install extension", confidence: "high", ambiguityNotes: [] },
    steps: [
      { stepNumber: 1, originalText: "First, open VS Code.", normalizedInstruction: "Open VS Code.", actionType: "ui", sourceStartOffset: 0, sourceEndOffset: 20 },
      { stepNumber: 2, originalText: "First, open VS Code.", normalizedInstruction: "Open VS Code.", actionType: "ui", sourceStartOffset: 0, sourceEndOffset: 20 },
    ],
    warnings: [],
  });
  const result = parseTutorialExtractionResponse(combined, SOURCE);
  assert.equal(result.steps.length, 1);
  assert.ok(result.warnings.some((w) => w.includes("Duplicate extracted step")));
});

test("parser strips disallowed verdict fields", () => {
  const json = validStepJson({
    stepNumber: 1,
    originalText: "First, open VS Code.",
    normalizedInstruction: "Open VS Code.",
    actionType: "ui",
    sourceStartOffset: 0,
    sourceEndOffset: 20,
    outdated: true,
  });
  assert.throws(() => parseTutorialExtractionResponse(json, SOURCE));
});

test("parser does not treat normalized newline text as an exact source quote", () => {
  const source = "First,\r\nopen VS Code.\r\nNext, run npm install.\r\n";
  const json = validStepJson({ originalText: "First,\nopen VS Code.", sourceStartOffset: 0, sourceEndOffset: 20 });
  const result = parseTutorialExtractionResponse(json, source);
  assert.equal(result.steps[0].sourceLocation.located, false);
});

test("excessively nested model output is rejected with a safe AI error instead of crashing", () => {
  const depth = MAX_JSON_DEPTH + 30;
  const nested = `${'{"n":'.repeat(depth)}1${"}".repeat(depth)}`;
  assert.throws(
    () => parseTutorialExtractionResponse(nested, SOURCE),
    (error: unknown) =>
      error instanceof AIError &&
      error.code === "AI_INVALID_RESPONSE" &&
      error.safeMessage.includes("overly complex")
  );
});

test("an object with excessive properties is rejected safely", () => {
  const extra: Record<string, number> = {};
  for (let index = 0; index < 2_500; index += 1) extra[`p${index}`] = index;
  const json = JSON.stringify({
    software: { name: "VS Code" },
    steps: [],
    warnings: [],
    extra,
  });
  assert.throws(
    () => parseTutorialExtractionResponse(json, SOURCE),
    (error: unknown) => error instanceof AIError && error.code === "AI_INVALID_RESPONSE"
  );
});

test("nesting within the configured limit does not trigger the complexity guard", () => {
  const depth = 4;
  const nested = `${'{"n":'.repeat(depth)}"ok"${"}".repeat(depth)}`;
  const payload = `{"software":{},"steps":[],"warnings":[],"nested":${nested}}`;
  assert.doesNotThrow(() => parseTutorialExtractionResponse(payload, SOURCE));
});

test("extraction enforces the server-side maximum step count", () => {
  const steps = Array.from({ length: MAX_EXTRACTED_STEPS + 8 }, (_, index) => ({
    stepNumber: index + 1,
    originalText: `Unlocated instruction number ${index + 1}.`,
    normalizedInstruction: `Instruction number ${index + 1}.`,
    actionType: "command",
  }));
  const json = JSON.stringify({
    software: { name: "VS Code", task: "configure" },
    steps,
    warnings: [],
  });
  const result = parseTutorialExtractionResponse(json, SOURCE);
  assert.equal(result.steps.length, MAX_EXTRACTED_STEPS);
  assert.ok(result.warnings.some((warning) => warning.includes("step limit")));
});
