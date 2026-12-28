import type {
  CuratedEvidenceSource,
  EvidenceQuery,
  EvidenceQueryResult,
  EvidenceRecord,
  EvidenceTrustIndex,
} from "../contracts";
import { findCuratedSources } from "./registry";
import { isBlockedHostname } from "@/lib/security/host-validation";
import { MAX_EVIDENCE_REDIRECTS, MAX_EVIDENCE_SOURCES_PER_STEP } from "../limits";

export const MAX_EVIDENCE_RESPONSE_BYTES = 256 * 1024;
export const MAX_EVIDENCE_EXCERPT_CHARS = 1_200;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_EVIDENCE_FETCH_TIMEOUT_MS = 8_000;

/**
 * Generic vocabulary can never independently establish that a specific feature
 * was removed, deprecated, or changed. Only feature/command terms count as
 * topical evidence identifiers.
 */
const GENERIC_TERMS = new Set([
  "the", "and", "for", "with", "using", "use", "how", "docs", "documentation",
  "removed", "removal", "remove", "removes", "deprecated", "deprecation", "deprecate",
  "module", "modules", "api", "apis", "change", "changed", "changes", "changing",
  "breaking", "replacement", "replace", "replaces", "migrate", "migration",
  "legacy", "obsolete", "archive", "release", "notes", "version", "update",
  "updates", "updated", "support", "supported", "standard", "library",
  "command", "commands", "feature", "features", "built-in", "builtin",
  "from", "into", "this", "that", "what", "new", "does", "not", "will",
  "was", "were", "should", "can", "have", "has", "been", "when", "then",
]);
const NON_VISIBLE_BLOCK_TAGS = ["script", "style", "noscript", "template", "head", "svg"];
const NAVIGATION_CONTAINER_TAGS = new Set(["div", "nav", "aside", "footer", "header", "section", "ul", "ol"]);
const NAVIGATION_MARKER_ATTR =
  /\b(?:class|id|role|aria-label)\s*=\s*["'][^"']*\b(?:sphinxsidebar|sidebarwrapper|sidebar|toc|table-of-contents|navigation|navbar|breadcrumb|related|footer|outline|menu)\b[^"']*["']/i;
const NAV_BOILERPLATE =
  /^(?:table of contents|navigation|previous topic|next topic|this page|show source|improve this page|report a bug|theme|navigation index|python\s*»)/i;
const NEGATIVE_RELATIONSHIPS = new Set([
  "documents_change",
  "documents_deprecation",
  "documents_removal",
  "documents_rename",
  "documents_relocation",
]);
const NEGATIVE_LANGUAGE = /\b(?:removed?|removal|deprecated|deprecation|obsolete|no\s+longer|replaced(?:\s+by)?|replacement|renamed|relocated|moved\s+to|discontinued|dropped|deleted|breaking\s+change)\b/gi;
const OPERATION_ROOTS = [
  "create", "run", "launch", "open", "execute", "install", "configure", "set",
  "start", "invoke", "call", "remove", "import", "reset", "update", "migrate",
  "copy", "delete", "select",
] as const;
const NON_INSTRUCTIONAL_CONTEXT = /\b(?:historical|quoted|quotes|metadata|does\s+not\s+(?:explain|describe|document|show|cover)|not\s+(?:an\s+instruction|for\s+creating))\b/i;
const trustedEvidenceRecords = new WeakSet<object>();
const trustedEvidenceIndexes = new WeakSet<object>();

interface QuerySignals {
  examples: string[];
  flags: string[];
  operationRoots: string[];
}

/** Shared per-request budget; decremented for every outbound evidence request, including redirects. */
export interface EvidenceFetchBudget {
  remaining: number;
}

export interface RetrieveEvidenceOptions {
  maxSources?: number;
  budget?: EvidenceFetchBudget;
  /** Optional epoch-ms deadline covering redirect hops and body reads. */
  deadline?: number;
}

export function isTrustedEvidenceRecord(value: unknown): value is EvidenceRecord {
  return typeof value === "object" && value !== null && trustedEvidenceRecords.has(value);
}

export function isTrustedEvidenceIndex(value: unknown): value is EvidenceTrustIndex {
  return typeof value === "object" && value !== null && trustedEvidenceIndexes.has(value);
}

function registerRetrievedEvidence(record: EvidenceRecord): EvidenceRecord {
  const frozen = Object.freeze({
    id: record.id,
    sourceId: record.sourceId,
    url: record.url,
    title: record.title,
    sourceType: record.sourceType,
    excerpt: record.excerpt,
    excerptVerified: record.excerptVerified,
    relationship: record.relationship,
    ...(record.softwareName ? { softwareName: record.softwareName } : {}),
    ...(record.softwareVersion ? { softwareVersion: record.softwareVersion } : {}),
    retrievedAt: record.retrievedAt,
  });
  trustedEvidenceRecords.add(frozen);
  return frozen;
}

function createRetrievedEvidenceIndex(records: readonly EvidenceRecord[]): EvidenceTrustIndex {
  const ids = new Set<string>();
  for (const record of records) {
    if (!isTrustedEvidenceRecord(record) || ids.has(record.id)) {
      throw new Error("Invalid retrieved evidence index.");
    }
    ids.add(record.id);
  }
  const frozenRecords = Object.freeze([...records]);
  const index = Object.freeze({ records: frozenRecords });
  trustedEvidenceIndexes.add(index);
  return index;
}

export function buildEvidenceQuery(input: {
  softwareName: string | null;
  tutorialVersion: string | null;
  task: string | null;
  instruction: string;
}): EvidenceQuery {
  return {
    softwareName: input.softwareName?.trim() || null,
    tutorialVersion: input.tutorialVersion?.trim() || null,
    task: input.task?.trim() || null,
    instruction: input.instruction.trim(),
  };
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function tokenize(text: string): string[] {
  return normalize(text)
    .toLowerCase()
    .split(/[^a-z0-9.+-]+/)
    .filter((term) => term.length >= 3 && !GENERIC_TERMS.has(term));
}

function keywordTokens(source: CuratedEvidenceSource): string[] {
  const aliasTokens = new Set(source.softwareAliases.flatMap((alias) => tokenize(alias)));
  return Array.from(
    new Set(
      [...source.keywords, ...(source.subjectIdentifiers ?? [])]
        .flatMap((keyword) => tokenize(keyword))
        .filter((term) => !aliasTokens.has(term))
    )
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-token/phrase match with optional plural suffix; avoids substring false positives. */
function matchesIdentifier(text: string, identifier: string): boolean {
  const tokens = normalize(identifier)
    .toLowerCase()
    .split(/[^a-z0-9.+-]+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const pattern = new RegExp(`\\b${tokens.map(escapeRegExp).join("\\s+")}(?:s|es)?\\b`, "i");
  return pattern.test(normalize(text));
}

function termPositions(text: string, term: string): number[] {
  const positions: number[] = [];
  const pattern = new RegExp(`\\b${escapeRegExp(term)}(?:s|es)?\\b`, "gi");
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) positions.push(match.index);
  }
  return positions;
}

function operationPositions(text: string, root: string): number[] {
  const positions: number[] = [];
  const stem = root.endsWith("e") ? root.slice(0, -1) : root;
  const pattern = new RegExp(`\\b(?:${escapeRegExp(root)}(?:s|d)?|${escapeRegExp(stem)}(?:s|ed|ing)?)\\b`, "gi");
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) positions.push(match.index);
  }
  return positions;
}

function extractQuerySignals(query: EvidenceQuery): QuerySignals {
  const queryText = normalize([query.task, query.instruction].filter(Boolean).join(" "));
  const examples = Array.from(new Set([
    ...Array.from(queryText.matchAll(/`([^`]+)`/g), (match) => normalize(match[1])),
    ...Array.from(queryText.matchAll(/\b(?:python(?:\d+(?:\.\d+)?)?\s+-m\s+[a-z][\w-]*|code\s+\.)/gi), (match) => normalize(match[0])),
  ].filter((example) => example.length >= 3)));
  const flags = Array.from(new Set(Array.from(queryText.matchAll(/--[a-z][\w-]*/gi), (match) => match[0].toLowerCase())));
  const operationRoots = OPERATION_ROOTS.filter((root) => operationPositions(queryText, root).length > 0);
  return { examples, flags, operationRoots };
}

function hasAssociatedNegativeLanguage(excerpt: string, subjectIdentifiers: string[]): boolean {
  const negativePositions = Array.from(excerpt.matchAll(NEGATIVE_LANGUAGE), (match) => match.index ?? -1)
    .filter((index) => index >= 0);
  if (negativePositions.length === 0) return false;
  const subjectPositions = subjectIdentifiers.flatMap((identifier) => {
    const tokens = normalize(identifier).toLowerCase().split(/[^a-z0-9.+-]+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const pattern = new RegExp(`\\b${tokens.map(escapeRegExp).join("\\s+")}(?:s|es)?\\b`, "gi");
    return Array.from(excerpt.matchAll(pattern), (match) => match.index ?? -1).filter((index) => index >= 0);
  });
  return subjectPositions.some((subject) =>
    negativePositions.some((negative) => Math.abs(negative - subject) <= 120)
  );
}

/**
 * Semantic relevance gate for negative evidence. Generic release-note language
 * ("removed", "deprecated", "module", "API") cannot establish that a specific
 * tutorial feature was removed: the source must declare subject identifiers,
 * the instruction and the validated excerpt must name the same subject, and
 * negative language must appear near that subject in the excerpt.
 */
function isRelevantEvidence(
  source: CuratedEvidenceSource,
  query: EvidenceQuery,
  excerpt: string,
  matchingTokens: string[],
  signals: QuerySignals
): boolean {
  if (matchingTokens.length === 0) return false;
  // Every source must match at least one specific feature/command term in the excerpt.
  const hasSpecificFeatureInExcerpt = matchingTokens.some((term) => termPositions(excerpt, term).length > 0);
  if (!hasSpecificFeatureInExcerpt) return false;
  if (NON_INSTRUCTIONAL_CONTEXT.test(excerpt)) return false;
  const hasExample = signals.examples.some((example) => excerpt.toLowerCase().includes(example.toLowerCase()));
  const hasOperation = signals.operationRoots.some((root) => operationPositions(excerpt, root).length > 0);
  const hasFlag = signals.flags.some((flag) => excerpt.toLowerCase().includes(flag));
  if (signals.examples.length > 0 && !hasExample && !hasFlag) return false;
  if (signals.operationRoots.length > 0 && !hasOperation) return false;

  if (!source.relationship || !NEGATIVE_RELATIONSHIPS.has(source.relationship)) return true;
  const identifiers = source.subjectIdentifiers ?? [];
  if (identifiers.length === 0) return false;

  const instructionSubjects = identifiers.filter(
    (identifier) => matchesIdentifier(query.instruction, identifier) || matchesIdentifier(query.task ?? "", identifier)
  );
  if (instructionSubjects.length === 0) return false;

  const excerptSubjects = instructionSubjects.filter((identifier) => matchesIdentifier(excerpt, identifier));
  return excerptSubjects.length > 0 && hasAssociatedNegativeLanguage(excerpt, excerptSubjects);
}

/** Returns a relevance score; zero means the source is unrelated to the query. */
function scoreSource(query: EvidenceQuery, source: CuratedEvidenceSource): number {
  const queryText = normalize([query.task, query.instruction].filter(Boolean).join(" ")).toLowerCase();
  const queryTokens = tokenize(queryText);
  const terms = new Set(keywordTokens(source));
  let score = queryTokens.filter((token) => terms.has(token)).length;

  const keywordPhrases = source.keywords
    .flatMap((keyword) => tokenize(keyword).join(" "))
    .filter(Boolean);
  const queryTokenString = queryTokens.join(" ");
  for (const phrase of new Set(keywordPhrases)) {
    if (phrase.includes(" ") && queryTokenString.includes(phrase)) score += 2;
  }
  return score;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
    .replace(/&amp;|&#38;/gi, "&")
    .replace(/&lt;|&#60;/gi, "<")
    .replace(/&gt;|&#62;/gi, ">")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
}

/**
 * Removes navigation/TOC/sidebar/footer containers using a shallow tag-depth
 * scanner. Unclosed navigation containers consume the remainder of the document
 * conservatively; main content containers (including role="main") are kept.
 */
function stripNavigationBlocks(html: string): string {
  const stack: Array<{ tag: string; skip: boolean }> = [];
  let kept = "";
  let cursor = 0;
  const tagPattern = /<(\/?)([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  for (const match of html.matchAll(tagPattern)) {
    const raw = match[0];
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrs = match[3] ?? "";
    const parentSkip = stack.some((entry) => entry.skip);
    if (!parentSkip) kept += html.slice(cursor, match.index);

    if (closing) {
      let index = stack.length - 1;
      while (index >= 0 && stack[index].tag !== tag) index -= 1;
      if (index >= 0) {
        const [popped] = stack.splice(index, 1);
        if (!popped.skip && !stack.some((entry) => entry.skip)) kept += raw;
      } else if (!parentSkip) {
        kept += raw;
      }
    } else if (NAVIGATION_CONTAINER_TAGS.has(tag) && !/\/\s*>$/.test(raw)) {
      const skip =
        parentSkip ||
        tag === "nav" ||
        tag === "aside" ||
        tag === "footer" ||
        NAVIGATION_MARKER_ATTR.test(attrs);
      stack.push({ tag, skip });
      if (!skip) kept += raw;
    } else if (!parentSkip) {
      kept += raw;
    }
    cursor = match.index + raw.length;
  }
  if (!stack.some((entry) => entry.skip)) kept += html.slice(cursor);
  return kept;
}

/**
 * Produces visible text segments separated at paragraph boundaries, excluding
 * navigation/TOC, scripts, styles, and comments. Unclosed non-visible or
 * navigation blocks consume the remainder of the document rather than leaking
 * markup or executable text into evidence.
 */
function extractVisibleSegments(rawBody: string): string[] {
  let text = stripNavigationBlocks(rawBody);
  // Source-code newlines are whitespace in HTML; only synthetic block-end
  // markers below create paragraph boundaries.
  text = text.replace(/[\r\n]+/g, " ");
  text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  for (const tag of NON_VISIBLE_BLOCK_TAGS) {
    const pattern = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?(?:<\\/${tag}\\s*>|$)`, "gi");
    text = text.replace(pattern, " ");
  }
  text = text.replace(
    /<\/(?:p|li|h[1-6]|pre|div|section|article|tr|dt|dd|blockquote|figcaption)\s*>|<br\s*\/?>/gi,
    "\n"
  );
  text = decodeHtmlEntities(text.replace(/<[^>]*>/g, " "));
  // Entity-decoded markup must not reintroduce tags into "visible" text.
  text = text.replace(/<[^>]*>/g, " ");
  return text.split("\n").map((segment) => normalize(segment)).filter(Boolean);
}

export function extractVisibleText(rawBody: string): string {
  return extractVisibleSegments(rawBody).join(" ");
}

export function validateEvidenceExcerpt(sourceText: string, excerpt: string): boolean {
  const cleanedExcerpt = normalize(excerpt);
  if (!cleanedExcerpt || cleanedExcerpt.length > MAX_EVIDENCE_EXCERPT_CHARS) return false;
  // Reject residual markup and control characters (including entity-decoded tags).
  if (/[<>\u0000-\u001f\u007f]/.test(cleanedExcerpt)) return false;
  return normalize(sourceText).includes(cleanedExcerpt);
}

const INSTRUCTIONAL_PROSE = /[.!?:;]/;
const CODE_SIGNAL = /`[^`]+`|\bpython\s+-m\b|\bgit\s+[a-z-]+\b/i;

function isInstructionalParagraph(segment: string): boolean {
  if (segment.length < 20 || segment.length > MAX_EVIDENCE_EXCERPT_CHARS) return false;
  if (NAV_BOILERPLATE.test(segment)) return false;
  if (/[»|¶]/.test(segment) && segment.length < 120) return false; // breadcrumb / bare heading
  return INSTRUCTIONAL_PROSE.test(segment) || CODE_SIGNAL.test(segment);
}

function isAdjacentHeading(segment: string): boolean {
  return segment.length <= 110 && !NAV_BOILERPLATE.test(segment) && !/[.!?]/.test(segment);
}

/**
 * Selects a contiguous paragraph window: an instructional paragraph, optionally
 * preceded by its immediate short heading when the heading names the subject
 * (e.g. "<h1>cgi</h1>" followed by "removed in version 3.13"). Working on
 * paragraph boundaries keeps navigation/TOC labels out and guarantees the
 * result is an exact substring of the normalized visible source text.
 */
function selectExcerpt(
  visibleText: string,
  segments: string[],
  matchingTokens: string[],
  signals: QuerySignals
): string | undefined {
  let bestExcerpt: string | undefined;
  let bestScore = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const paragraph = segments[index];
    if (!isInstructionalParagraph(paragraph)) continue;
    const heading =
      index > 0 && isAdjacentHeading(segments[index - 1]) ? segments[index - 1] : undefined;
    const candidate = heading ? `${heading} ${paragraph}` : paragraph;
    if (candidate.length > MAX_EVIDENCE_EXCERPT_CHARS || NAV_BOILERPLATE.test(candidate)) continue;
    const distinct = matchingTokens.filter((token) => termPositions(candidate, token).length > 0).length;
    if (distinct === 0) continue;

    const sentenceSignal = INSTRUCTIONAL_PROSE.test(paragraph) ? 2 : 0;
    const codeSignal = CODE_SIGNAL.test(paragraph) ? 2 : 0;
    const exampleSignal = signals.examples.filter((example) => candidate.toLowerCase().includes(example.toLowerCase())).length * 8;
    const flagSignal = signals.flags.filter((flag) => candidate.toLowerCase().includes(flag)).length * 4;
    const operationSignal = signals.operationRoots.filter((root) => operationPositions(paragraph, root).length > 0).length * 3;
    const nonInstructionalPenalty = NON_INSTRUCTIONAL_CONTEXT.test(candidate) ? 20 : 0;
    const score =
      distinct * 3 + sentenceSignal + codeSignal + exampleSignal + flagSignal + operationSignal -
      nonInstructionalPenalty + Math.min(paragraph.length, 600) / 250 + (heading ? 1 : 0);
    if (score > bestScore && validateEvidenceExcerpt(visibleText, candidate)) {
      bestScore = score;
      bestExcerpt = candidate;
    }
  }
  return bestExcerpt;
}

function toEvidenceRecord(
  source: CuratedEvidenceSource,
  query: EvidenceQuery,
  visibleText: string,
  segments: string[],
  approvedUrl: string,
  matchingTokens: string[],
  signals: QuerySignals
): EvidenceRecord | undefined {
  const excerpt = selectExcerpt(visibleText, segments, matchingTokens, signals);
  if (!excerpt || !validateEvidenceExcerpt(visibleText, excerpt)) return undefined;
  if (!isRelevantEvidence(source, query, excerpt, matchingTokens, signals)) return undefined;
  return {
    id: `${source.id}:${createStableId(excerpt)}`,
    sourceId: source.id,
    url: approvedUrl,
    title: source.title,
    sourceType: source.sourceType,
    excerpt,
    excerptVerified: true,
    relationship: source.relationship ?? "supports_current",
    ...(query.softwareName ? { softwareName: query.softwareName } : {}),
    ...(source.softwareVersion ? { softwareVersion: source.softwareVersion } : {}),
    retrievedAt: new Date().toISOString(),
  };
}

function createStableId(value: string): string {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16);
}

/**
 * Canonicalizes and enforces HTTPS, exact approved-host, no credentials,
 * default port, and non-blocked destination rules on every URL and redirect.
 */
export function isApprovedEvidenceUrl(rawUrl: string, approvedHost: string): string | null {
  if (!approvedHost || isBlockedHostname(approvedHost)) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  if (url.hostname.toLowerCase() !== approvedHost.toLowerCase()) return null;
  if (isBlockedHostname(url.hostname)) return null;
  return url.toString();
}

function isApprovedSourceUrl(source: CuratedEvidenceSource): boolean {
  return isApprovedEvidenceUrl(source.url, source.approvedHost) !== null;
}

/**
 * Canonical key for exact curated-source identity. Trailing-slash variants of
 * the same curated URL are equivalent; any other path/query change is not,
 * preventing a redirect from inheriting another document's registry metadata.
 */
function canonicalSourceKey(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.hash) return null;
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.protocol}//${url.hostname.toLowerCase()}${pathname}${url.search}`;
  } catch {
    return null;
  }
}

async function readWithDeadline<T>(promise: Promise<T>, deadline: number | undefined): Promise<T> {
  if (deadline === undefined) return promise;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Evidence response deadline exceeded.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Evidence response deadline exceeded.")), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readBoundedText(response: Response, deadline?: number): Promise<string> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!contentType || !["text/html", "application/xhtml+xml", "text/plain"].includes(contentType)) {
    throw new Error("Evidence response had an unsupported content type.");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_EVIDENCE_RESPONSE_BYTES) {
    throw new Error("Evidence response exceeded the configured size limit.");
  }
  if (!response.body) throw new Error("Evidence response had no body.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await readWithDeadline(reader.read(), deadline);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_EVIDENCE_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("Evidence response exceeded the configured size limit.");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // irrelevant for safety; request is being rejected
  }
}

async function fetchApprovedSource(
  source: CuratedEvidenceSource,
  query: EvidenceQuery,
  budget: EvidenceFetchBudget | undefined,
  matchingTokens: string[],
  records: EvidenceRecord[],
  warnings: string[],
  deadline: number | undefined,
  signals: QuerySignals
): Promise<void> {
  let currentUrl = isApprovedEvidenceUrl(source.url, source.approvedHost);
  const expectedKey = currentUrl ? canonicalSourceKey(currentUrl) : null;
  if (!currentUrl || !expectedKey) {
    warnings.push(`${source.id} has an unsafe or unapproved URL and was skipped.`);
    return;
  }

  for (let redirects = 0; ; redirects += 1) {
    if (budget && budget.remaining <= 0) {
      warnings.push("The per-request evidence fetch budget was exhausted; remaining sources were not checked.");
      return;
    }
    if (budget) budget.remaining -= 1;

    let response: Response;
    try {
      const remaining = deadline === undefined
        ? DEFAULT_EVIDENCE_FETCH_TIMEOUT_MS
        : Math.min(DEFAULT_EVIDENCE_FETCH_TIMEOUT_MS, deadline - Date.now());
      if (remaining <= 0) throw new Error("Evidence response deadline exceeded.");
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), remaining);
      try {
        response = await fetch(currentUrl, {
          method: "GET",
          headers: { accept: "text/html, application/xhtml+xml, text/plain;q=0.9" },
          signal: controller.signal,
          cache: "no-store",
          redirect: "manual",
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      warnings.push(`${source.id} could not be safely retrieved.`);
      return;
    }

    // Defend against fetchers that silently followed a redirect before returning.
    if (response.url && !isApprovedEvidenceUrl(response.url, source.approvedHost)) {
      cancelBody(response);
      warnings.push(`${source.id} returned content from an unapproved domain.`);
      return;
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      cancelBody(response);
      if (redirects >= MAX_EVIDENCE_REDIRECTS) {
        warnings.push(`${source.id} exceeded the maximum allowed redirect chain.`);
        return;
      }
      const location = response.headers.get("location");
      if (!location || /[\u0000-\u001f\u007f\\]/.test(location)) {
        warnings.push(`${source.id} returned an unsafe redirect destination.`);
        return;
      }
      let nextUrl: string | null = null;
      try {
        nextUrl = isApprovedEvidenceUrl(new URL(location, currentUrl).toString(), source.approvedHost);
      } catch {
        nextUrl = null;
      }
      if (!nextUrl) {
        warnings.push(`${source.id} redirected to an unapproved, insecure, or blocked destination.`);
        return;
      }
      if (canonicalSourceKey(nextUrl) !== expectedKey) {
        warnings.push(`${source.id} redirected away from the exact curated source and was not recorded.`);
        return;
      }
      currentUrl = nextUrl;
      continue;
    }

    if (!response.ok) {
      warnings.push(`${source.id} was unavailable for evidence retrieval.`);
      return;
    }

    try {
      const body = await readBoundedText(response, deadline);
      const segments = extractVisibleSegments(body);
      const record = toEvidenceRecord(source, query, segments.join(" "), segments, currentUrl, matchingTokens, signals);
      if (record) records.push(registerRetrievedEvidence(record));
      else warnings.push(`${source.id} did not contain a validated relevant excerpt.`);
    } catch {
      warnings.push(`${source.id} could not be safely retrieved.`);
    }
    return;
  }
}

export async function retrieveCuratedEvidence(
  query: EvidenceQuery,
  options: RetrieveEvidenceOptions = {}
): Promise<EvidenceQueryResult> {
  const maxSources = Math.min(
    Math.max(1, options.maxSources ?? MAX_EVIDENCE_SOURCES_PER_STEP),
    MAX_EVIDENCE_SOURCES_PER_STEP
  );
  const scored = findCuratedSources(query.softwareName)
    .filter(isApprovedSourceUrl)
    .map((source) => ({ source, score: scoreSource(query, source) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSources);

  if (scored.length === 0) {
    return {
      query,
      records: [],
      trustedEvidenceIndex: createRetrievedEvidenceIndex([]),
      warnings: ["No approved authoritative source matched this software and instruction."],
    };
  }

  const records: EvidenceRecord[] = [];
  const warnings: string[] = [];
  const signals = extractQuerySignals(query);
  for (const { source, score } of scored) {
    if (options.budget && options.budget.remaining <= 0) {
      warnings.push("The per-request evidence fetch budget was exhausted; remaining sources were not checked.");
      break;
    }
    const matchingTokens = tokenize([query.task, query.instruction].filter(Boolean).join(" "))
      .filter((token) => keywordTokens(source).includes(token));
    if (score === 0 || matchingTokens.length === 0) continue;
    await fetchApprovedSource(source, query, options.budget, matchingTokens, records, warnings, options.deadline, signals);
  }

  if (records.length === 0) warnings.push("No validated excerpt was found in the approved sources.");
  const trustedEvidenceIndex = createRetrievedEvidenceIndex(records);
  return { query, records: [...trustedEvidenceIndex.records], trustedEvidenceIndex, warnings };
}
