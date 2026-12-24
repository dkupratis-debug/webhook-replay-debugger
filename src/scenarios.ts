import { signWebhook, verifyWebhook } from "./signature.js";
import {
  classifyHttpOutcome,
  createRng,
  DEFAULT_RETRY_POLICY,
  nextRetryDelayMs,
  shouldDeadLetter,
  type RetryPolicy,
} from "./retry.js";
import { EventStore } from "./store.js";

export const SCENARIO_NAMES = [
  "happy-path",
  "stale-replay",
  "duplicate-delivery",
  "payload-conflict",
  "flaky-503-recovery",
  "poison-dlq",
] as const;

export type ScenarioName = (typeof SCENARIO_NAMES)[number];

export interface TimelineStep {
  tMs: number;
  actor: string;
  action: string;
  detail: string;
  status?: string;
}

export interface ScenarioResult {
  scenario: ScenarioName;
  ok: boolean;
  summary: string;
  timeline: TimelineStep[];
  events: ReturnType<EventStore["listEvents"]>;
  dlq: ReturnType<EventStore["listDlq"]>;
}

const DEMO_SECRET = "whsec_demo_fictional_primary";
const DEMO_NOW_SECONDS = 1_735_689_600; // 2025-01-01T00:00:00Z, fixed for determinism
const DEMO_NOW_MS = DEMO_NOW_SECONDS * 1000;

const POLICY: RetryPolicy = {
  ...DEFAULT_RETRY_POLICY,
  jitter: "seeded",
  seed: 7,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
  maxAttempts: 4,
};

function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value);
}

export function parseScenarioName(value: string): ScenarioName | null {
  return isScenarioName(value) ? value : null;
}

function invoicePayload(eventId: string, amountCents: number): string {
  return JSON.stringify({
    event_id: eventId,
    type: "invoice.paid",
    fictional: true,
    data: {
      invoice_id: "inv_demo_1001",
      customer_id: "cus_demo_acme",
      amount_cents: amountCents,
      currency: "usd",
    },
  });
}

function signedHeader(payload: string, timestamp: number): string {
  return signWebhook({ secret: DEMO_SECRET, payload, timestamp });
}

export function runScenario(name: ScenarioName): ScenarioResult {
  switch (name) {
    case "happy-path":
      return runHappyPath();
    case "stale-replay":
      return runStaleReplay();
    case "duplicate-delivery":
      return runDuplicateDelivery();
    case "payload-conflict":
      return runPayloadConflict();
    case "flaky-503-recovery":
      return runFlakyRecovery();
    case "poison-dlq":
      return runPoisonDlq();
    default: {
      const exhaustive: never = name;
      throw new Error(`unknown scenario: ${String(exhaustive)}`);
    }
  }
}

function runHappyPath(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const payload = invoicePayload("evt_demo_happy_001", 4200);
  const header = signedHeader(payload, DEMO_NOW_SECONDS);

  timeline.push({
    tMs: 0,
    actor: "sender",
    action: "sign",
    detail: `Signed fictional invoice.paid as ${header}`,
  });

  const verified = verifyWebhook({
    header,
    payload,
    secrets: DEMO_SECRET,
    nowSeconds: DEMO_NOW_SECONDS,
  });
  timeline.push({
    tMs: 5,
    actor: "receiver",
    action: "verify",
    detail: verified.ok ? "Signature accepted" : `Rejected: ${verified.reason}`,
    status: verified.ok ? "ok" : verified.reason,
  });

  const decision = store.recordIncoming("evt_demo_happy_001", payload, DEMO_NOW_MS);
  timeline.push({
    tMs: 8,
    actor: "store",
    action: "idempotency",
    detail: `Outcome ${decision.outcome}`,
    status: decision.outcome,
  });

  store.recordAttempt(
    "evt_demo_happy_001",
    {
      atMs: DEMO_NOW_MS + 12,
      statusCode: 200,
      outcome: "delivered",
      reason: "success",
    },
    DEMO_NOW_MS + 12,
  );
  timeline.push({
    tMs: 12,
    actor: "receiver",
    action: "deliver",
    detail: "Handler returned 200; event marked delivered",
    status: "delivered",
  });

  return {
    scenario: "happy-path",
    ok: verified.ok && decision.outcome === "accepted",
    summary: "Valid signature, first-seen event ID, handler 200.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

function runStaleReplay(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const payload = invoicePayload("evt_demo_stale_001", 4200);
  const staleTimestamp = DEMO_NOW_SECONDS - 3_600;
  const header = signedHeader(payload, staleTimestamp);

  timeline.push({
    tMs: 0,
    actor: "attacker",
    action: "replay",
    detail: `Replayed a previously captured signature with t=${staleTimestamp}`,
  });

  const verified = verifyWebhook({
    header,
    payload,
    secrets: DEMO_SECRET,
    nowSeconds: DEMO_NOW_SECONDS,
    toleranceSeconds: 300,
  });

  timeline.push({
    tMs: 4,
    actor: "receiver",
    action: "verify",
    detail: verified.ok
      ? "Unexpectedly accepted stale signature"
      : `Rejected stale replay (${verified.reason})`,
    status: verified.ok ? "ok" : verified.reason,
  });

  return {
    scenario: "stale-replay",
    ok: !verified.ok && verified.reason === "timestamp_expired",
    summary: "Captured signature outside the 300s replay window is rejected.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

function runDuplicateDelivery(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const payload = invoicePayload("evt_demo_dup_001", 1800);
  const header = signedHeader(payload, DEMO_NOW_SECONDS);

  const firstVerify = verifyWebhook({
    header,
    payload,
    secrets: DEMO_SECRET,
    nowSeconds: DEMO_NOW_SECONDS,
  });
  const first = store.recordIncoming("evt_demo_dup_001", payload, DEMO_NOW_MS);
  store.recordAttempt(
    "evt_demo_dup_001",
    {
      atMs: DEMO_NOW_MS + 10,
      statusCode: 200,
      outcome: "delivered",
      reason: "success",
    },
    DEMO_NOW_MS + 10,
  );
  timeline.push({
    tMs: 10,
    actor: "receiver",
    action: "first-delivery",
    detail: `verify=${firstVerify.ok ? "ok" : "fail"} idempotency=${first.outcome} handler=200`,
    status: first.outcome,
  });

  const second = store.recordIncoming("evt_demo_dup_001", payload, DEMO_NOW_MS + 50);
  timeline.push({
    tMs: 50,
    actor: "receiver",
    action: "duplicate-delivery",
    detail: "Same event ID and payload hash; return idempotent 200 without reprocessing",
    status: second.outcome,
  });

  return {
    scenario: "duplicate-delivery",
    ok: first.outcome === "accepted" && second.outcome === "duplicate",
    summary: "Second delivery of the same event is a safe duplicate.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

function runPayloadConflict(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const original = invoicePayload("evt_demo_conflict_001", 1800);
  const mutated = invoicePayload("evt_demo_conflict_001", 9900);

  const first = store.recordIncoming("evt_demo_conflict_001", original, DEMO_NOW_MS);
  timeline.push({
    tMs: 0,
    actor: "receiver",
    action: "first-delivery",
    detail: `Accepted original payload hash ${first.record.payloadHash.slice(0, 12)}…`,
    status: first.outcome,
  });

  const conflict = store.recordIncoming(
    "evt_demo_conflict_001",
    mutated,
    DEMO_NOW_MS + 20,
  );
  timeline.push({
    tMs: 20,
    actor: "receiver",
    action: "conflict",
    detail: "Same event ID with a different payload hash; reject with 409 Conflict",
    status: conflict.outcome,
  });

  return {
    scenario: "payload-conflict",
    ok: first.outcome === "accepted" && conflict.outcome === "conflict",
    summary: "Reused event ID with a mutated body is a conflict, not a duplicate.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

function runFlakyRecovery(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const payload = invoicePayload("evt_demo_flaky_001", 2500);
  const rng = createRng(POLICY.seed);
  store.recordIncoming("evt_demo_flaky_001", payload, DEMO_NOW_MS);

  const responses: Array<{ status: number; retryAfter?: string }> = [
    { status: 503 },
    { status: 429, retryAfter: "1" },
    { status: 200 },
  ];

  let clock = 0;
  let previousDelay: number | undefined;
  let recovered = false;

  for (let i = 0; i < responses.length; i += 1) {
    const attempt = i + 1;
    const response = responses[i];
    if (response === undefined) {
      break;
    }
    const outcome = classifyHttpOutcome(
      response.status,
      response.retryAfter,
      DEMO_NOW_MS + clock,
    );
    const delay = nextRetryDelayMs(outcome, attempt, POLICY, rng, previousDelay);
    const step: TimelineStep = {
      tMs: clock,
      actor: "receiver",
      action: `attempt-${attempt}`,
      detail:
        delay === undefined
          ? `HTTP ${response.status} classified ${outcome.kind}`
          : `HTTP ${response.status} classified ${outcome.kind}; retry in ${delay}ms`,
      status: outcome.kind,
    };
    timeline.push(step);

    const recorded = {
      atMs: DEMO_NOW_MS + clock,
      statusCode: response.status,
      outcome: outcome.kind === "delivered" ? "delivered" as const : "retryable" as const,
      reason: outcome.reason,
    };
    if (delay !== undefined) {
      store.recordAttempt(
        "evt_demo_flaky_001",
        { ...recorded, delayMs: delay, nextRetryAtMs: DEMO_NOW_MS + clock + delay },
        DEMO_NOW_MS + clock,
      );
      previousDelay = delay;
      clock += delay;
    } else {
      store.recordAttempt("evt_demo_flaky_001", recorded, DEMO_NOW_MS + clock);
      recovered = outcome.kind === "delivered";
    }
  }

  return {
    scenario: "flaky-503-recovery",
    ok: recovered && store.getEvent("evt_demo_flaky_001")?.status === "delivered",
    summary: "Retryable 503 and 429 recover on a later 200 using deterministic backoff.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

function runPoisonDlq(): ScenarioResult {
  const store = new EventStore();
  const timeline: TimelineStep[] = [];
  const payload = invoicePayload("evt_demo_poison_001", 100);
  const rng = createRng(POLICY.seed);
  store.recordIncoming("evt_demo_poison_001", payload, DEMO_NOW_MS);

  const outcome = classifyHttpOutcome(400);
  timeline.push({
    tMs: 0,
    actor: "receiver",
    action: "attempt-1",
    detail: "HTTP 400 is non-retryable; skip remaining attempts",
    status: outcome.kind,
  });

  store.recordAttempt(
    "evt_demo_poison_001",
    {
      atMs: DEMO_NOW_MS,
      statusCode: 400,
      outcome: "non_retryable",
      reason: outcome.reason,
    },
    DEMO_NOW_MS,
  );

  const dead = shouldDeadLetter(outcome, 1, POLICY);
  let dlqId = "";
  if (dead) {
    const entry = store.moveToDlq(
      "evt_demo_poison_001",
      "non_retryable_http_400",
      DEMO_NOW_MS + 1,
    );
    dlqId = entry.id;
    timeline.push({
      tMs: 1,
      actor: "dlq",
      action: "enqueue",
      detail: `Moved evt_demo_poison_001 to DLQ (${entry.reason})`,
      status: "dead_letter",
    });
  }

  // Exhausted retries path is also demonstrated with a second fictional event.
  const timeoutPayload = invoicePayload("evt_demo_poison_timeout", 100);
  store.recordIncoming("evt_demo_poison_timeout", timeoutPayload, DEMO_NOW_MS + 10);
  let clock = 10;
  let previousDelay: number | undefined;
  for (let attempt = 1; attempt <= POLICY.maxAttempts; attempt += 1) {
    const timeoutOutcome = classifyHttpOutcome(null);
    const delay = nextRetryDelayMs(
      timeoutOutcome,
      attempt,
      POLICY,
      rng,
      previousDelay,
    );
    store.recordAttempt(
      "evt_demo_poison_timeout",
      {
        atMs: DEMO_NOW_MS + clock,
        statusCode: null,
        outcome: "timeout",
        reason: timeoutOutcome.reason,
        ...(delay !== undefined ? { delayMs: delay, nextRetryAtMs: DEMO_NOW_MS + clock + delay } : {}),
      },
      DEMO_NOW_MS + clock,
    );
    timeline.push({
      tMs: clock,
      actor: "receiver",
      action: `timeout-attempt-${attempt}`,
      detail:
        delay === undefined
          ? "Network timeout; max attempts reached"
          : `Network timeout; retry in ${delay}ms`,
      status: "retryable",
    });
    if (delay === undefined) {
      store.moveToDlq(
        "evt_demo_poison_timeout",
        "max_attempts_exhausted",
        DEMO_NOW_MS + clock + 1,
      );
      timeline.push({
        tMs: clock + 1,
        actor: "dlq",
        action: "enqueue",
        detail: "Timeouts exhausted; event moved to DLQ",
        status: "dead_letter",
      });
      break;
    }
    previousDelay = delay;
    clock += delay;
  }

  void dlqId;

  return {
    scenario: "poison-dlq",
    ok: store.listDlq().length === 2,
    summary: "HTTP 400 goes to DLQ immediately; repeated timeouts exhaust retries into DLQ.",
    timeline,
    events: store.listEvents(),
    dlq: store.listDlq(),
  };
}

export function formatScenarioText(result: ScenarioResult): string {
  const lines = [
    `Scenario: ${result.scenario}`,
    `Result:   ${result.ok ? "PASS" : "FAIL"}`,
    `Summary:  ${result.summary}`,
    "",
    "Timeline:",
  ];
  for (const step of result.timeline) {
    const status = step.status === undefined ? "" : ` [${step.status}]`;
    lines.push(
      `  t+${String(step.tMs).padStart(5, " ")}ms  ${step.actor.padEnd(10, " ")}  ${step.action}${status}`,
    );
    lines.push(`           ${step.detail}`);
  }
  lines.push("");
  lines.push(`Events: ${result.events.length}  DLQ: ${result.dlq.length}`);
  return `${lines.join("\n")}\n`;
}
