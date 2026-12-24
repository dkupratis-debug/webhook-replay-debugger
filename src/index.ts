export {
  DEFAULT_TOLERANCE_SECONDS,
  SIGNATURE_HEADER_NAME,
  computeHmacSha256Hex,
  parseSignatureHeader,
  signWebhook,
  timingSafeEqualBytes,
  timingSafeEqualHex,
  verifyWebhook,
} from "./signature.js";
export type {
  ParsedSignatureHeader,
  SignWebhookInput,
  VerifyFailureReason,
  VerifyWebhookInput,
  VerifyWebhookResult,
} from "./signature.js";

export { EventStore, fingerprintPayload } from "./store.js";
export type {
  AttemptOutcome,
  DeliveryAttempt,
  DlqEntry,
  EventRecord,
  EventStatus,
  IdempotencyDecision,
  IdempotencyOutcome,
  PayloadBytes,
  StoreSnapshot,
} from "./store.js";

export {
  DEFAULT_RETRY_POLICY,
  classifyHttpOutcome,
  computeBackoffMs,
  createRng,
  exponentialDelayMs,
  nextRetryDelayMs,
  parseRetryAfterMs,
  shouldDeadLetter,
} from "./retry.js";
export type {
  ClassifiedOutcome,
  DeliveryKind,
  JitterMode,
  RetryPolicy,
} from "./retry.js";

export { escapeHtml } from "./escape.js";
export { runScenario, SCENARIO_NAMES } from "./scenarios.js";
export { startServer, createDebuggerServer } from "./server.js";
export { runCli } from "./cli.js";
