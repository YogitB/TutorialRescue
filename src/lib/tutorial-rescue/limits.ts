/**
 * Server-side resource limits for pasted-text extraction and verification.
 *
 * These bounds protect a single request's work. They are NOT a global rate
 * limiter, a multi-instance quota, or a spending cap: public deployment still
 * requires hosting-level rate limiting and provider budget controls.
 */

export const MAX_EXTRACTED_STEPS = 12;
export const MAX_EVIDENCE_SOURCES_PER_STEP = 3;
export const MAX_TOTAL_EVIDENCE_FETCHES_PER_REQUEST = 12;
export const MAX_CONCURRENT_STEP_ANALYSES = 2;
export const MAX_CONCURRENT_REQUESTS_PER_INSTANCE = 4;
export const MAX_EVIDENCE_REDIRECTS = 3;
export const MAX_JSON_DEPTH = 12;
export const MAX_JSON_PROPERTIES = 2_000;
