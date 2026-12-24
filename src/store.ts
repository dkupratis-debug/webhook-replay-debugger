import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type IdempotencyOutcome = "accepted" | "duplicate" | "conflict";

export type EventStatus =
  | "accepted"
  | "duplicate"
  | "conflict"
  | "delivered"
  | "retrying"
  | "dead_letter";

export type AttemptOutcome = "delivered" | "retryable" | "non_retryable" | "timeout";

export interface DeliveryAttempt {
  attempt: number;
  atMs: number;
  statusCode: number | null;
  outcome: AttemptOutcome;
  reason: string;
  delayMs?: number;
  nextRetryAtMs?: number;
}

export interface EventRecord {
  eventId: string;
  payload: string;
  payloadHash: string;
  status: EventStatus;
  firstSeenAtMs: number;
  updatedAtMs: number;
  attempts: DeliveryAttempt[];
}

export interface DlqEntry {
  id: string;
  eventId: string;
  payload: string;
  payloadHash: string;
  reason: string;
  attempts: number;
  deadLetteredAtMs: number;
  replayedAtMs?: number;
}

export interface IdempotencyDecision {
  outcome: IdempotencyOutcome;
  record: EventRecord;
}

export interface StoreSnapshot {
  version: 1;
  exportedAtMs: number;
  events: EventRecord[];
  dlq: DlqEntry[];
}

export type PayloadBytes = string | Buffer | Uint8Array;

function payloadToRawBytes(payload: PayloadBytes): Buffer | Uint8Array {
  return typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
}

function payloadToStoredString(payload: PayloadBytes): string {
  return typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
}

export function fingerprintPayload(payload: PayloadBytes): string {
  const rawBytes = payloadToRawBytes(payload);
  return createHash("sha256").update(rawBytes).digest("hex");
}

function cloneEvent(record: EventRecord): EventRecord {
  return {
    ...record,
    attempts: record.attempts.map((attempt) => ({ ...attempt })),
  };
}

function cloneDlq(entry: DlqEntry): DlqEntry {
  return { ...entry };
}

export class EventStore {
  private readonly events = new Map<string, EventRecord>();
  private readonly dlq = new Map<string, DlqEntry>();

  recordIncoming(
    eventId: string,
    payload: PayloadBytes,
    nowMs: number = Date.now(),
  ): IdempotencyDecision {
    if (eventId.trim().length === 0) {
      throw new Error("eventId must be a non-empty string");
    }

    const payloadHash = fingerprintPayload(payload);
    const existing = this.events.get(eventId);

    if (existing === undefined) {
      const record: EventRecord = {
        eventId,
        payload: payloadToStoredString(payload),
        payloadHash,
        status: "accepted",
        firstSeenAtMs: nowMs,
        updatedAtMs: nowMs,
        attempts: [],
      };
      this.events.set(eventId, record);
      return { outcome: "accepted", record: cloneEvent(record) };
    }

    if (existing.payloadHash === payloadHash) {
      existing.updatedAtMs = nowMs;
      return { outcome: "duplicate", record: cloneEvent(existing) };
    }

    return {
      outcome: "conflict",
      record: cloneEvent({
        ...existing,
        status: "conflict",
        updatedAtMs: nowMs,
      }),
    };
  }

  recordAttempt(
    eventId: string,
    attempt: Omit<DeliveryAttempt, "attempt"> & { attempt?: number },
    nowMs: number = Date.now(),
  ): EventRecord {
    const record = this.requireEvent(eventId);
    const nextAttempt = attempt.attempt ?? record.attempts.length + 1;
    const stored: DeliveryAttempt = {
      attempt: nextAttempt,
      atMs: attempt.atMs,
      statusCode: attempt.statusCode,
      outcome: attempt.outcome,
      reason: attempt.reason,
    };
    if (attempt.delayMs !== undefined) {
      stored.delayMs = attempt.delayMs;
    }
    if (attempt.nextRetryAtMs !== undefined) {
      stored.nextRetryAtMs = attempt.nextRetryAtMs;
    }
    record.attempts.push(stored);
    record.updatedAtMs = nowMs;

    if (attempt.outcome === "delivered") {
      record.status = "delivered";
    } else if (attempt.outcome === "retryable" || attempt.outcome === "timeout") {
      record.status = "retrying";
    }

    return cloneEvent(record);
  }

  moveToDlq(
    eventId: string,
    reason: string,
    nowMs: number = Date.now(),
  ): DlqEntry {
    const record = this.requireEvent(eventId);
    record.status = "dead_letter";
    record.updatedAtMs = nowMs;

    const entry: DlqEntry = {
      id: randomUUID(),
      eventId,
      payload: record.payload,
      payloadHash: record.payloadHash,
      reason,
      attempts: record.attempts.length,
      deadLetteredAtMs: nowMs,
    };
    this.dlq.set(entry.id, entry);
    return cloneDlq(entry);
  }

  getEvent(eventId: string): EventRecord | undefined {
    const record = this.events.get(eventId);
    return record === undefined ? undefined : cloneEvent(record);
  }

  listEvents(): EventRecord[] {
    return [...this.events.values()]
      .sort((a, b) => a.firstSeenAtMs - b.firstSeenAtMs)
      .map(cloneEvent);
  }

  listDlq(): DlqEntry[] {
    return [...this.dlq.values()]
      .sort((a, b) => a.deadLetteredAtMs - b.deadLetteredAtMs)
      .map(cloneDlq);
  }

  getDlq(id: string): DlqEntry | undefined {
    const entry = this.dlq.get(id);
    return entry === undefined ? undefined : cloneDlq(entry);
  }

  replayDlq(id: string, nowMs: number = Date.now()): {
    entry: DlqEntry;
    record: EventRecord;
  } {
    const entry = this.dlq.get(id);
    if (entry === undefined) {
      throw new Error(`DLQ entry not found: ${id}`);
    }
    entry.replayedAtMs = nowMs;

    const record = this.requireEvent(entry.eventId);
    record.status = "accepted";
    record.updatedAtMs = nowMs;
    this.dlq.delete(id);

    return { entry: cloneDlq(entry), record: cloneEvent(record) };
  }

  exportSnapshot(nowMs: number = Date.now()): StoreSnapshot {
    return {
      version: 1,
      exportedAtMs: nowMs,
      events: this.listEvents(),
      dlq: this.listDlq(),
    };
  }

  exportSnapshotJson(nowMs: number = Date.now()): string {
    return `${JSON.stringify(this.exportSnapshot(nowMs), null, 2)}\n`;
  }

  loadSnapshot(snapshot: StoreSnapshot): void {
    if (snapshot.version !== 1) {
      throw new Error(`unsupported snapshot version: ${String(snapshot.version)}`);
    }
    this.events.clear();
    this.dlq.clear();
    for (const event of snapshot.events) {
      this.events.set(event.eventId, cloneEvent(event));
    }
    for (const entry of snapshot.dlq) {
      this.dlq.set(entry.id, cloneDlq(entry));
    }
  }

  loadSnapshotJson(json: string): void {
    const parsed = JSON.parse(json) as StoreSnapshot;
    this.loadSnapshot(parsed);
  }

  writeSnapshotFile(path: string, nowMs: number = Date.now()): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.exportSnapshotJson(nowMs), "utf8");
  }

  loadSnapshotFile(path: string): void {
    this.loadSnapshotJson(readFileSync(path, "utf8"));
  }

  clear(): void {
    this.events.clear();
    this.dlq.clear();
  }

  private requireEvent(eventId: string): EventRecord {
    const record = this.events.get(eventId);
    if (record === undefined) {
      throw new Error(`event not found: ${eventId}`);
    }
    return record;
  }
}
