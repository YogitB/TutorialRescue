import type { EvidenceRecord, StepVerification, VerificationInput } from "../contracts";

const POSITIVE_RELATIONSHIPS = new Set(["supports_current", "supports_compatibility"]);
const NEGATIVE_RELATIONSHIPS = new Set([
  "documents_change",
  "documents_deprecation",
  "documents_removal",
  "documents_rename",
  "documents_relocation",
]);

function scopeOf(item: EvidenceRecord): string | undefined {
  const scope = item.softwareVersion?.trim();
  return scope || undefined;
}

function isNegative(item: EvidenceRecord): boolean {
  return NEGATIVE_RELATIONSHIPS.has(item.relationship);
}

function isPositive(item: EvidenceRecord): boolean {
  return POSITIVE_RELATIONSHIPS.has(item.relationship);
}

const NAV_BOILERPLATE =
  /^(?:table of contents|navigation|previous topic|next topic|this page|show source|improve this page|report a bug|theme|navigation index)\b/i;

/**
 * Deterministic, conservative verification policy.
 *
 * Version semantics are deliberately separated:
 * - `input.tutorialVersion` is the version claimed by the submitted tutorial.
 * - `input.currentVersion` is an independently known current software version,
 *   never inferred from the tutorial version.
 * - `evidence[].softwareVersion` is the applicability scope of an official
 *   source, never assigned arbitrarily by this policy.
 *
 * When applicability cannot be established, the policy returns
 * `unable_to_verify` or `ambiguous` rather than claiming `outdated`/`changed`.
 */
export function decideStepVerification(input: VerificationInput, verifiedAt = new Date().toISOString()): StepVerification {
  // Navigation/TOC excerpts are never substantive support, even if a caller
  // passes them with excerptVerified set.
  const evidence = input.evidence.filter(
    (item) => item.excerptVerified && !NAV_BOILERPLATE.test(item.excerpt.trim())
  );
  const tutorialVersion = input.tutorialVersion?.trim() || null;

  if (evidence.length === 0) {
    return {
      stepId: input.stepId,
      evidenceIds: [],
      verifiedAt,
      status: "unable_to_verify",
      explanation: "No validated authoritative evidence was available for this instruction.",
      confidence: "low",
      warnings: [],
    };
  }

  // Filter version-inapplicable evidence BEFORE checking conflicts so that a
  // mismatched scope cannot create a false conflict or pollute evidenceIds.
  const mismatched = evidence.filter((item) => {
    const scope = scopeOf(item);
    return scope !== undefined && tutorialVersion !== null && scope !== tutorialVersion;
  });
  const applicable = evidence.filter((item) => !mismatched.includes(item));
  const evidenceIds = applicable.map((item) => item.id);
  const common = { stepId: input.stepId, evidenceIds, verifiedAt };
  const mismatchedWarning = mismatched.length > 0
    ? `Ignored ${mismatched.length} evidence record(s) whose version scope did not match the tutorial version (${tutorialVersion ?? "unknown"}).`
    : null;
  const warnings = mismatchedWarning ? [mismatchedWarning] : [];

  if (applicable.length === 0) {
    return {
      ...common,
      status: "unable_to_verify",
      explanation: "None of the available evidence applies to the tutorial version.",
      confidence: "low",
      warnings,
    };
  }

  const positiveScopes = new Set(
    applicable.filter(isPositive).map(scopeOf).filter((scope): scope is string => Boolean(scope))
  );
  if (positiveScopes.size > 1) {
    return {
      ...common,
      status: "ambiguous",
      explanation: "Positive authoritative evidence applies to conflicting software versions.",
      confidence: "low",
      warnings: ["Version-specific positive evidence conflicts and requires manual review.", ...warnings],
    };
  }

  // Version-applicable decisive evidence takes precedence over unversioned
  // negative records, while the uncertainty warning is preserved.
  const versionApplicableNegatives = tutorialVersion !== null
    ? applicable.filter((item) => isNegative(item) && scopeOf(item) === tutorialVersion)
    : [];
  const unversionedNegatives = applicable.filter((item) => isNegative(item) && !scopeOf(item));
  const unversionedWarning = "Version applicability for the documented change or removal was not established; manual review is required.";

  if (versionApplicableNegatives.length === 0 && unversionedNegatives.length > 0) {
    return {
      ...common,
      status: "ambiguous",
      explanation: "Authoritative evidence documents a change or removal, but its version applicability could not be established.",
      confidence: "low",
      warnings: [unversionedWarning, ...warnings],
    };
  }

  const negativeScopes = new Set(
    versionApplicableNegatives.map(scopeOf).filter((scope): scope is string => Boolean(scope))
  );
  if (negativeScopes.size > 1) {
    return {
      ...common,
      status: "ambiguous",
      explanation: "Authoritative evidence documents changes or removals for conflicting software versions.",
      confidence: "low",
      warnings: ["Version-specific change evidence conflicts and requires manual review.", ...warnings],
    };
  }

  const applicablePositives = applicable.filter(isPositive);
  const scopedRemovals = versionApplicableNegatives.filter((item) => item.relationship === "documents_removal");
  const scopedChanges = versionApplicableNegatives.filter((item) => item.relationship !== "documents_removal");
  const additionalWarnings = versionApplicableNegatives.length > 0 && unversionedNegatives.length > 0
    ? [...warnings, unversionedWarning]
    : warnings;

  if ((scopedRemovals.length > 0 || scopedChanges.length > 0) && applicablePositives.length > 0) {
    return {
      ...common,
      status: "ambiguous",
      explanation: "Validated authoritative evidence contains both positive support and a documented change or removal.",
      confidence: "low",
      warnings: ["Contradictory evidence requires manual review.", ...additionalWarnings],
    };
  }

  if (scopedRemovals.length > 0) {
    return {
      ...common,
      status: "outdated",
      explanation: "Authoritative evidence documents removal or incompatibility for the relevant tutorial version.",
      confidence: "high",
      // Version scope of the decisive evidence, NOT the current software version.
      softwareVersion: tutorialVersion ?? undefined,
      warnings: additionalWarnings,
    };
  }

  if (scopedChanges.length > 0) {
    return {
      ...common,
      status: "changed",
      explanation: "Authoritative evidence documents a change to the behavior or workflow described by this step.",
      confidence: "high",
      softwareVersion: tutorialVersion ?? undefined,
      warnings: additionalWarnings,
    };
  }

  if (applicablePositives.length > 0) {
    const versionScopedPositive = applicablePositives.some((item) => scopeOf(item) !== undefined);
    // Unknown tutorial version means version-scoped positive evidence cannot
    // establish high-confidence applicability.
    const confidence = versionScopedPositive && tutorialVersion !== null ? "high" : "medium";
    const positiveWarnings = versionScopedPositive && tutorialVersion === null
      ? [...warnings, "Tutorial version is unknown; version-scoped positive evidence does not establish applicability to this tutorial."]
      : warnings;
    return {
      ...common,
      status: "current",
      explanation: "Validated authoritative evidence supports the instruction for the relevant software context.",
      confidence,
      softwareVersion: versionScopedPositive && tutorialVersion !== null ? tutorialVersion : undefined,
      warnings: positiveWarnings,
    };
  }

  return {
    ...common,
    status: "unable_to_verify",
    explanation: "The available evidence does not establish whether this instruction is current or changed.",
    confidence: "low",
    warnings,
  };
}
