export type JitterMode = "none" | "seeded" | "full" | "decorrelated";

export type DeliveryKind = "delivered" | "retryable" | "non_retryable";

export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  jitter: JitterMode;
  seed: number;
}

export interface ClassifiedOutcome {
  kind: DeliveryKind;
  statusCode: number | null;
  retryAfterMs?: number;
  reason: string;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseDelayMs: 200,
  maxDelayMs: 5_000,
  maxAttempts: 5,
  jitter: "seeded",
  seed: 42,
};

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createRng(seed: number): () => number {
  return mulberry32(seed);
}

function clampDelay(delayMs: number, maxDelayMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    return 0;
  }
  return Math.min(Math.floor(delayMs), maxDelayMs);
}

export function exponentialDelayMs(attempt: number, policy: RetryPolicy): number {
  const exponent = Math.max(0, attempt - 1);
  const raw = policy.baseDelayMs * 2 ** exponent;
  return clampDelay(raw, policy.maxDelayMs);
}

/**
 * Delay before the next attempt. `attempt` is the 1-based attempt that just failed.
 * `previousDelayMs` is required for decorrelated jitter after the first failure.
 */
export function computeBackoffMs(
  attempt: number,
  policy: RetryPolicy,
  rng: () => number,
  previousDelayMs?: number,
): number {
  const cap = exponentialDelayMs(attempt, policy);

  switch (policy.jitter) {
    case "none":
      return cap;
    case "seeded": {
      // Deterministic +/- 20% jitter around the exponential delay.
      const spread = 0.2;
      const factor = 1 - spread + rng() * (spread * 2);
      return clampDelay(cap * factor, policy.maxDelayMs);
    }
    case "full":
      return clampDelay(rng() * cap, policy.maxDelayMs);
    case "decorrelated": {
      const previous = previousDelayMs ?? policy.baseDelayMs;
      const low = policy.baseDelayMs;
      const high = Math.max(low, previous * 3);
      const sampled = low + rng() * (high - low);
      return clampDelay(sampled, policy.maxDelayMs);
    }
    default: {
      const exhaustive: never = policy.jitter;
      throw new Error(`unsupported jitter mode: ${String(exhaustive)}`);
    }
  }
}

export function parseRetryAfterMs(
  header: string | undefined,
  nowMs: number,
): number | undefined {
  if (header === undefined) {
    return undefined;
  }
  const trimmed = header.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (/^[0-9]+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) {
    return undefined;
  }
  return Math.max(0, dateMs - nowMs);
}

export function classifyHttpOutcome(
  statusCode: number | null,
  retryAfterHeader?: string,
  nowMs: number = Date.now(),
): ClassifiedOutcome {
  if (statusCode === null) {
    return {
      kind: "retryable",
      statusCode: null,
      reason: "network_timeout",
    };
  }

  if (statusCode >= 200 && statusCode <= 299) {
    return {
      kind: "delivered",
      statusCode,
      reason: "success",
    };
  }

  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);

  if (statusCode === 429 || (statusCode >= 500 && statusCode <= 599)) {
    const outcome: ClassifiedOutcome = {
      kind: "retryable",
      statusCode,
      reason: statusCode === 429 ? "rate_limited" : "server_error",
    };
    if (retryAfterMs !== undefined) {
      outcome.retryAfterMs = retryAfterMs;
    }
    return outcome;
  }

  if (statusCode >= 400 && statusCode <= 499) {
    return {
      kind: "non_retryable",
      statusCode,
      reason: "client_error",
    };
  }

  return {
    kind: "retryable",
    statusCode,
    reason: "unexpected_status",
  };
}

export function nextRetryDelayMs(
  outcome: ClassifiedOutcome,
  attempt: number,
  policy: RetryPolicy,
  rng: () => number,
  previousDelayMs?: number,
): number | undefined {
  if (outcome.kind !== "retryable") {
    return undefined;
  }
  if (attempt >= policy.maxAttempts) {
    return undefined;
  }
  if (outcome.retryAfterMs !== undefined) {
    return clampDelay(outcome.retryAfterMs, policy.maxDelayMs);
  }
  return computeBackoffMs(attempt, policy, rng, previousDelayMs);
}

export function shouldDeadLetter(
  outcome: ClassifiedOutcome,
  attempt: number,
  policy: RetryPolicy,
): boolean {
  if (outcome.kind === "delivered") {
    return false;
  }
  if (outcome.kind === "non_retryable") {
    return true;
  }
  return attempt >= policy.maxAttempts;
}
