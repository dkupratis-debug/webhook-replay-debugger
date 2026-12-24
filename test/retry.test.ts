import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyHttpOutcome,
  computeBackoffMs,
  createRng,
  exponentialDelayMs,
  nextRetryDelayMs,
  parseRetryAfterMs,
  shouldDeadLetter,
  type RetryPolicy,
} from "../src/retry.js";

const policy: RetryPolicy = {
  baseDelayMs: 200,
  maxDelayMs: 1_000,
  maxAttempts: 4,
  jitter: "none",
  seed: 1,
};

describe("retry", () => {
  it("computes exponential delays capped at maxDelayMs", () => {
    assert.equal(exponentialDelayMs(1, policy), 200);
    assert.equal(exponentialDelayMs(2, policy), 400);
    assert.equal(exponentialDelayMs(3, policy), 800);
    assert.equal(exponentialDelayMs(4, policy), 1_000);
  });

  it("produces deterministic seeded jitter", () => {
    const seeded: RetryPolicy = { ...policy, jitter: "seeded", seed: 99 };
    const a = computeBackoffMs(2, seeded, createRng(99));
    const b = computeBackoffMs(2, seeded, createRng(99));
    const c = computeBackoffMs(2, seeded, createRng(100));
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.ok(a >= 320 && a <= 480);
  });

  it("supports full and decorrelated jitter modes", () => {
    const full = computeBackoffMs(3, { ...policy, jitter: "full" }, () => 0.5);
    assert.equal(full, 400);
    const decorrelated = computeBackoffMs(
      2,
      { ...policy, jitter: "decorrelated" },
      () => 0,
      200,
    );
    assert.equal(decorrelated, 200);
  });

  it("classifies HTTP outcomes", () => {
    assert.equal(classifyHttpOutcome(204).kind, "delivered");
    assert.equal(classifyHttpOutcome(429).kind, "retryable");
    assert.equal(classifyHttpOutcome(503).kind, "retryable");
    assert.equal(classifyHttpOutcome(null).reason, "network_timeout");
    assert.equal(classifyHttpOutcome(400).kind, "non_retryable");
    assert.equal(classifyHttpOutcome(404).kind, "non_retryable");
  });

  it("honors Retry-After seconds and HTTP dates", () => {
    assert.equal(parseRetryAfterMs("2", 0), 2000);
    const now = Date.parse("Wed, 01 Jan 2025 00:00:00 GMT");
    assert.equal(parseRetryAfterMs("Wed, 01 Jan 2025 00:00:05 GMT", now), 5000);

    const limited = classifyHttpOutcome(429, "3", 0);
    assert.equal(limited.retryAfterMs, 3000);
    const delay = nextRetryDelayMs(limited, 1, policy, createRng(1));
    assert.equal(delay, 1000);
  });

  it("routes non-retryable errors and exhausted attempts to DLQ", () => {
    assert.equal(shouldDeadLetter(classifyHttpOutcome(400), 1, policy), true);
    assert.equal(shouldDeadLetter(classifyHttpOutcome(503), 1, policy), false);
    assert.equal(shouldDeadLetter(classifyHttpOutcome(503), 4, policy), true);
    assert.equal(shouldDeadLetter(classifyHttpOutcome(200), 1, policy), false);
    assert.equal(nextRetryDelayMs(classifyHttpOutcome(503), 4, policy, createRng(1)), undefined);
  });
});
