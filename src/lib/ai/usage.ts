/**
 * Process-local resource controls in this project are deliberately bounded and
 * non-durable:
 *
 * - `src/lib/tutorial-rescue/request-concurrency.ts` caps in-flight
 *   provider-triggering work per Node.js process (`MAX_CONCURRENT_REQUESTS_PER_INSTANCE`
 *   = 4 in `src/lib/tutorial-rescue/limits.ts`) and returns HTTP 429 when that
 *   process-local cap is saturated. It is not a global rate limiter, shared
 *   quota, spending cap, or multi-instance protection.
 * - `InMemoryAIUsageTracker` / `getDefaultAIUsageTracker()` below keep a bounded
 *   in-memory event log (default 200 events) in one process only. Events are
 *   lost on restart and are not aggregated across instances; this is not a
 *   durable audit ledger or cost enforcement mechanism.
 * - `estimateCostUsd` emits a total only when both token counts and both
 *   configured rates are known, so incomplete data is never reported as a
 *   complete, potentially understated total. Token usage fields remain owned
 *   by the caller and are preserved verbatim.
 *
 * Public deployment still requires hosting-level rate limiting, provider
 * budget caps, and durable usage accounting.
 */
import type { AIUsage } from "./types";

export interface AIUsageRecord {
  timestamp: string;
  purpose: string;
  providerId: string;
  providerKind: string;
  model: string;
  success: boolean;
  latencyMs: number;
  usage?: AIUsage;
  errorCode?: string;
  requestId?: string;
}

export interface AIUsageTracker {
  record(event: AIUsageRecord): Promise<void> | void;
}

export class NoopAIUsageTracker implements AIUsageTracker {
  record(): void {
    // Intentionally no-op. Useful when tracking is not configured.
  }
}

/**
 * Bounded, process-local, in-memory usage log.
 * Not persistent and not shared across server instances; safe for single-process
 * synchronous record() calls but not a cross-process audit ledger.
 */
export class InMemoryAIUsageTracker implements AIUsageTracker {
  private readonly events: AIUsageRecord[] = [];
  private readonly maxEvents: number;

  constructor(maxEvents = 200) {
    this.maxEvents = Math.max(1, Math.floor(maxEvents));
  }

  record(event: AIUsageRecord): void {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  getRecentEvents(): AIUsageRecord[] {
    return [...this.events];
  }
}

function validTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function validRate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Conservative total-cost estimate. A total is returned only when both input
 * and output token counts are known and both corresponding per-1k rates are
 * configured finite non-negative numbers. Partial token counts or rates never
 * produce a total that would understate actual spend; the returned object
 * contains only cost fields so callers retain their accurate token counts.
 */
export function estimateCostUsd(input: {
  inputTokens?: number;
  outputTokens?: number;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
}): { estimatedCostUsd?: number; costIsEstimated: boolean } {
  const inputTokens = validTokenCount(input.inputTokens);
  const outputTokens = validTokenCount(input.outputTokens);
  const inputRate = validRate(input.costPer1kInputUsd);
  const outputRate = validRate(input.costPer1kOutputUsd);

  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    inputRate === undefined ||
    outputRate === undefined
  ) {
    return { estimatedCostUsd: undefined, costIsEstimated: false };
  }

  const inputCost = (inputRate * inputTokens) / 1000;
  const outputCost = (outputRate * outputTokens) / 1000;
  const total = inputCost + outputCost;

  return { estimatedCostUsd: Number(total.toFixed(8)), costIsEstimated: true };
}

const defaultTracker: AIUsageTracker = new InMemoryAIUsageTracker();

export function getDefaultAIUsageTracker(): AIUsageTracker {
  return defaultTracker;
}
