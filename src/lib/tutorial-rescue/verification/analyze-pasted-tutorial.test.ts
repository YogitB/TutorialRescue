import test from "node:test";
import assert from "node:assert/strict";

import type { AIProvider } from "@/lib/ai/provider";
import type { AICompletionResponse } from "@/lib/ai/types";
import { AIError } from "@/lib/ai/errors";
import type { NormalizedTutorialStep } from "../contracts";
import { createPastedTextSourceDocument } from "../ingestion/pasted-text-adapter";
import { MAX_CONCURRENT_STEP_ANALYSES, MAX_TOTAL_EVIDENCE_FETCHES_PER_REQUEST } from "../limits";
import { analyzePastedTutorial, hasVerifiedPastedTextProvenance } from "./analyze-pasted-tutorial";

const INPUT = {
  kind: "pasted_text" as const,
  text: "Run git reset to update the index.\nCreate a branch with git branch feature-x.",
};

function makeProvider(outputText: string): AIProvider {
  return {
    info: { id: "test-provider", kind: "openai-compatible", displayName: "Test", defaultModel: "test-model", configured: true, capabilities: { jsonSchema: true, plainJsonObject: true, streaming: false, toolCalling: false } },
    capabilities: { jsonSchema: true, plainJsonObject: true, streaming: false, toolCalling: false },
    complete: async (): Promise<AICompletionResponse> => ({ providerId: "test-provider", providerKind: "openai-compatible", model: "test-model", outputText, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, warnings: [] }),
  } as unknown as AIProvider;
}

function extractionJson(
  steps: Array<Record<string, unknown>> = [
    { stepNumber: 1, originalText: "Run git reset to update the index.", normalizedInstruction: "Run git reset to update the index.", actionType: "command", sourceStartOffset: 0, sourceEndOffset: 35 },
    { stepNumber: 2, originalText: "Create a branch with git branch feature-x.", normalizedInstruction: "Create a branch with git branch feature-x.", actionType: "command", sourceStartOffset: 36, sourceEndOffset: 80 },
  ],
  software: Record<string, unknown> = {
    name: "Git",
    versionMentioned: "2.40",
    platformMentioned: null,
    task: "manage branches and reset",
    confidence: "high",
    ambiguityNotes: [],
  },
): string {
  return JSON.stringify({
    software,
    steps,
    warnings: [],
  });
}

async function analyzeWithMockEvidence(
  input: { kind: "pasted_text"; text: string },
  outputText: string,
): Promise<{ result: Awaited<ReturnType<typeof analyzePastedTutorial>>; fetchUrls: string[] }> {
  const fetchUrls: string[] = [];
  const result = await withFetch(
    (url) => {
      fetchUrls.push(url);
      return "Git reset resets the index and working tree. Git branch creates, lists, and deletes branches.";
    },
    () => analyzePastedTutorial(input, {
      aiProvider: makeProvider(outputText),
      allowInjectedProviderForTests: true,
      now: () => "2026-01-01T00:00:00.000Z",
    }),
  );
  return { result, fetchUrls };
}

async function withFetch<T>(bodyByUrl: (url: string) => string | Error | Promise<string | Error>, operation: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const body = await bodyByUrl(String(input));
    if (body instanceof Error) throw body;
    return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
  }) as typeof fetch;
  try {
    return await operation();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("orchestration returns extracted steps, validated evidence, and verification", async () => {
  let fetchCount = 0;
  const result = await withFetch(
    () => {
      fetchCount += 1;
      return "Git reset resets the index and working tree. Git branch creates, lists, and deletes branches.";
    },
    () => analyzePastedTutorial(INPUT, {
      aiProvider: makeProvider(extractionJson()),
      allowInjectedProviderForTests: true,
      now: () => "2026-01-01T00:00:00.000Z",
    }),
  );
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0].verification.status, "current");
  assert.equal(result.steps[0].evidence[0].excerptVerified, true);
  assert.equal(result.steps[0].step.textOrigin, "exact_source");
  assert.ok(fetchCount > 0);
  assert.equal(result.steps[0].step.provenance.sourceDocumentId, result.sourceDocument.id);
  assert.equal(result.steps[0].query.instruction, result.steps[0].step.originalText);
});

test("orchestration returns unable_to_verify when no approved source matches", async () => {
  const output = extractionJson().replaceAll('"Git"', '"Unknown Software"');
  const result = await withFetch(() => "not used", () => analyzePastedTutorial(INPUT, {
    aiProvider: makeProvider(output),
    allowInjectedProviderForTests: true,
  }));
  assert.equal(result.steps.every((step) => step.verification.status === "unable_to_verify"), true);
});

test("orchestration preserves valid results when one evidence fetch fails", async () => {
  let calls = 0;
  const result = await withFetch(() => {
      calls += 1;
      return calls === 1 ? "Git reset resets the index." : new Error("network failure");
    }, () => analyzePastedTutorial(INPUT, {
      aiProvider: makeProvider(extractionJson()),
      allowInjectedProviderForTests: true,
    }));
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0].verification.status, "current");
  assert.equal(result.steps[1].verification.status, "unable_to_verify");
});

test("contradictory normalized text cannot change the evidence query or verification result", async () => {
  const originalText = "Run git reset to update the index.";
  const normalizedInstruction = "Delete branch feature-x with git branch -D.";
  const { result } = await analyzeWithMockEvidence(
    { kind: "pasted_text", text: originalText },
    extractionJson([{
      stepNumber: 1,
      originalText,
      normalizedInstruction,
      actionType: "command",
      sourceStartOffset: 0,
      sourceEndOffset: originalText.length,
    }]),
  );

  assert.equal(result.steps[0].step.normalizedInstruction, normalizedInstruction);
  assert.equal(result.steps[0].query.instruction, originalText);
  assert.equal(result.steps[0].verification.status, "current");
  assert.ok(result.steps[0].verification.evidenceIds.length > 0);
});

test("contradictory normalized text cannot retrieve negative evidence for a benign source step", async () => {
  const originalText = "Print Hello, world.";
  const normalizedInstruction = "Do not import cgi in Python 3.13.";
  const fetchedUrls: string[] = [];
  const result = await withFetch((url) => {
    fetchedUrls.push(url);
    return "Deprecated since version 3.11, removed in version 3.13. The cgi module is no longer part of the Python standard library.";
  }, () => analyzePastedTutorial(
    { kind: "pasted_text", text: originalText },
    {
      aiProvider: makeProvider(extractionJson(
        [{
          stepNumber: 1,
          originalText,
          normalizedInstruction,
          actionType: "concept",
          sourceStartOffset: 0,
          sourceEndOffset: originalText.length,
        }],
        {
          name: "Python",
          versionMentioned: "3.13",
          platformMentioned: null,
          task: null,
          confidence: "high",
          ambiguityNotes: [],
        },
      )),
      allowInjectedProviderForTests: true,
      now: () => "2026-01-01T00:00:00.000Z",
    },
  ));

  assert.deepEqual(fetchedUrls, []);
  assert.equal(result.steps[0].query.instruction, originalText);
  assert.deepEqual(result.steps[0].evidence, []);
  assert.equal(result.steps[0].verification.status, "unable_to_verify");
});

test("unlocated steps skip retrieval, remain unable_to_verify, and retain provenance warnings", async () => {
  const { result, fetchUrls } = await analyzeWithMockEvidence(
    { kind: "pasted_text", text: "This section introduces Git concepts." },
    extractionJson([{
      stepNumber: 1,
      originalText: "Run git reset to update the index.",
      normalizedInstruction: "Run git reset to update the index.",
      actionType: "command",
    }]),
  );

  assert.equal(fetchUrls.length, 0);
  assert.equal(result.steps[0].step.provenance.kind, "unlocated");
  assert.equal(result.steps[0].query.instruction, "");
  assert.deepEqual(result.steps[0].evidence, []);
  assert.equal(result.steps[0].verification.status, "unable_to_verify");
  assert.ok(result.steps[0].warnings.some((warning) => warning.includes("not an exact source quotation")));
  assert.ok(result.steps[0].warnings.some((warning) => warning.includes("retrieval was skipped")));
  assert.ok(result.warnings.some((warning) => warning.includes("could not be located exactly")));
});

test("exhausted repeated-text fallback stays unlocated and skips retrieval", async () => {
  const originalText = "Run git reset to update the index.";
  const input = { kind: "pasted_text" as const, text: `${originalText}\nTail.` };
  const firstStep = {
    stepNumber: 1,
    originalText,
    normalizedInstruction: originalText,
    actionType: "command",
    sourceStartOffset: 0,
    sourceEndOffset: originalText.length,
  };
  const baseline = await analyzeWithMockEvidence(
    input,
    extractionJson([firstStep]),
  );
  const { result, fetchUrls } = await analyzeWithMockEvidence(
    input,
    extractionJson([
      firstStep,
      {
        stepNumber: 2,
        originalText,
        normalizedInstruction: originalText,
        actionType: "command",
      },
    ]),
  );

  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[1].step.provenance.kind, "unlocated");
  assert.equal(result.steps[1].query.instruction, "");
  assert.deepEqual(result.steps[1].evidence, []);
  assert.equal(result.steps[1].verification.status, "unable_to_verify");
  assert.deepEqual(fetchUrls, baseline.fetchUrls);
});

test("located and unlocated steps retrieve and verify independently", async () => {
  const originalText = "Run git reset to update the index.";
  const input = { kind: "pasted_text" as const, text: originalText };
  const locatedStep = {
    stepNumber: 1,
    originalText,
    normalizedInstruction: originalText,
    actionType: "command",
    sourceStartOffset: 0,
    sourceEndOffset: originalText.length,
  };
  const { fetchUrls: locatedFetchUrls } = await analyzeWithMockEvidence(
    input,
    extractionJson([locatedStep]),
  );
  const { result, fetchUrls } = await analyzeWithMockEvidence(
    input,
    extractionJson([
      locatedStep,
      {
        stepNumber: 2,
        originalText: "An invented instruction that is not in the tutorial.",
        normalizedInstruction: originalText,
        actionType: "command",
      },
    ]),
  );

  assert.ok(locatedFetchUrls.length > 0);
  assert.equal(fetchUrls.length, locatedFetchUrls.length);
  assert.equal(result.steps[0].verification.status, "current");
  assert.ok(result.steps[0].evidence.length > 0);
  assert.equal(result.steps[1].verification.status, "unable_to_verify");
  assert.deepEqual(result.steps[1].evidence, []);
});

test("inconsistent provenance signals fail closed", () => {
  const sourceText = "Open VS Code.";
  const sourceDocument = createPastedTextSourceDocument({ kind: "pasted_text", text: sourceText });
  const location = { startOffset: 0, endOffset: 13, located: true };
  const pastedTextProvenance = {
    kind: "pasted_text" as const,
    sourceDocumentId: sourceDocument.id,
    location,
    exactMatch: true,
  };
  const sourceStep: NormalizedTutorialStep = {
    id: `${sourceDocument.id}:step-1`,
    stepNumber: 1,
    originalText: "Open VS Code.",
    normalizedInstruction: "Open VS Code.",
    actionType: "ui",
    textOrigin: "exact_source",
    provenance: pastedTextProvenance,
    extractionConfidence: "high",
    warnings: [],
  };
  const inconsistentSteps: unknown[] = [
    { ...sourceStep, provenance: { ...pastedTextProvenance, exactMatch: false } },
    { ...sourceStep, provenance: { ...pastedTextProvenance, location: { ...location, located: false } } },
    { ...sourceStep, textOrigin: "unverified_model_generated" },
    {
      ...sourceStep,
      provenance: {
        kind: "unlocated",
        sourceDocumentId: "source-1",
        reason: "No exact source location.",
        exactMatch: false,
      },
    },
    { ...sourceStep, originalText: "A different source instruction." },
    {
      ...sourceStep,
      provenance: { ...pastedTextProvenance, sourceDocumentId: "another-source" },
    },
    {
      ...sourceStep,
      provenance: { ...pastedTextProvenance, location: { ...location, startOffset: -1 } },
    },
    {
      ...sourceStep,
      provenance: { ...pastedTextProvenance, location: { ...location, startOffset: 0.5 } },
    },
    {
      ...sourceStep,
      provenance: { ...pastedTextProvenance, location: { ...location, endOffset: 14 } },
    },
    {
      ...sourceStep,
      provenance: {
        ...pastedTextProvenance,
        location: { ...location, startOffset: 8, endOffset: 4 },
      },
    },
    { ...sourceStep, provenance: undefined },
    { ...sourceStep, provenance: { ...pastedTextProvenance, location: null } },
  ];

  assert.equal(hasVerifiedPastedTextProvenance(sourceStep, sourceDocument), true);
  for (const inconsistentStep of inconsistentSteps) {
    assert.doesNotThrow(() => hasVerifiedPastedTextProvenance(inconsistentStep, sourceDocument));
    assert.equal(hasVerifiedPastedTextProvenance(inconsistentStep, sourceDocument), false);
  }
  assert.equal(
    hasVerifiedPastedTextProvenance(sourceStep, {
      ...sourceDocument,
      content: { kind: "pdf", pages: [] },
    }),
    false,
  );
});

test("analyzer provenance gate rejects surrogate-splitting offsets", () => {
  const sourceText = "😀x";
  const sourceDocument = createPastedTextSourceDocument({ kind: "pasted_text", text: sourceText });
  const makeStep = (
    originalText: string,
    startOffset: number,
    endOffset: number,
  ): NormalizedTutorialStep => ({
    id: `${sourceDocument.id}:step-unicode`,
    stepNumber: 1,
    originalText,
    normalizedInstruction: originalText,
    actionType: "other",
    textOrigin: "exact_source",
    provenance: {
      kind: "pasted_text",
      sourceDocumentId: sourceDocument.id,
      exactMatch: true,
      location: { startOffset, endOffset, located: true },
    },
    extractionConfidence: "high",
    warnings: [],
  });

  assert.equal(
    hasVerifiedPastedTextProvenance(makeStep("\ude00", 1, 2), sourceDocument),
    false,
  );
  assert.equal(
    hasVerifiedPastedTextProvenance(makeStep("\ud83d", 0, 1), sourceDocument),
    false,
  );
  assert.equal(
    hasVerifiedPastedTextProvenance(makeStep("😀", 0, 2), sourceDocument),
    true,
  );
});

test("orchestration preserves safe provider failure behavior", async () => {
  await assert.rejects(
    analyzePastedTutorial(INPUT, {
      aiProvider: {
        ...makeProvider("{}"),
        complete: async () => {
          throw new AIError({ code: "AI_UPSTREAM_UNAVAILABLE", message: "internal provider detail", safeMessage: "safe provider failure", retryable: true });
        },
      } as AIProvider,
      allowInjectedProviderForTests: true,
    }),
    (error: { code?: string }) => error.code === "AI_UPSTREAM_UNAVAILABLE"
  );
});

test("production evidence fetcher disables automatic redirect following", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: unknown; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: input, init });
    return new Response("Git reset resets the index and working tree.", { status: 200, headers: { "content-type": "text/plain" } }) as Response;
  }) as typeof fetch;
  try {
    await analyzePastedTutorial(INPUT, {
      aiProvider: makeProvider(extractionJson()),
      allowInjectedProviderForTests: true,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(calls.length > 0);
  assert.equal(calls.every((call) => call.init?.redirect === "manual"), true);
  assert.equal(calls.every((call) => call.init?.cache === "no-store"), true);
});

test("orchestration enforces total evidence fetch budget and concurrent step processing limits", async () => {
  const text = Array.from({ length: 12 }, (_, index) => `Instruction ${index + 1}: git reset, branch, create, delete, index, working tree.`).join("\n");
  const steps = Array.from({ length: 12 }, (_, index) => {
    const originalText = `Instruction ${index + 1}: git reset, branch, create, delete, index, working tree.`;
    return {
      stepNumber: index + 1,
      originalText,
      normalizedInstruction: originalText,
      actionType: "command",
      sourceStartOffset: index === 0 ? 0 : undefined,
      sourceEndOffset: index === 0 ? originalText.length : undefined,
    };
  });
  const output = JSON.stringify({
    software: { name: "Git", versionMentioned: "2.40", task: "reset and branch", confidence: "high", ambiguityNotes: [] },
    steps,
    warnings: [],
  });
  let totalFetches = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await withFetch(async () => {
    totalFetches += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return "Git reset resets the index and working tree. Git branch creates a branch.";
  }, () => analyzePastedTutorial({ kind: "pasted_text", text }, {
      aiProvider: makeProvider(output),
      allowInjectedProviderForTests: true,
    }));
  assert.equal(result.steps.length, 12);
  assert.equal(totalFetches, MAX_TOTAL_EVIDENCE_FETCHES_PER_REQUEST);
  assert.equal(maxInFlight, MAX_CONCURRENT_STEP_ANALYSES);
  assert.ok(result.warnings.some((warning) => warning.includes("evidence fetch budget")));
});
