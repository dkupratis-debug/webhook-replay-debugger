import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EventStore, fingerprintPayload } from "../src/store.js";

describe("store", () => {
  it("accepts a new event ID", () => {
    const store = new EventStore();
    const payload = '{"event_id":"evt_1","n":1}';
    const decision = store.recordIncoming("evt_1", payload, 1000);
    assert.equal(decision.outcome, "accepted");
    assert.equal(decision.record.payloadHash, fingerprintPayload(payload));
    assert.equal(store.listEvents().length, 1);
  });

  it("treats the same ID and payload hash as a duplicate", () => {
    const store = new EventStore();
    const payload = '{"event_id":"evt_1","n":1}';
    store.recordIncoming("evt_1", payload, 1000);
    const duplicate = store.recordIncoming("evt_1", payload, 1001);
    assert.equal(duplicate.outcome, "duplicate");
    assert.equal(store.listEvents().length, 1);
  });

  it("treats the same ID with a different payload hash as a conflict", () => {
    const store = new EventStore();
    store.recordIncoming("evt_1", '{"n":1}', 1000);
    const conflict = store.recordIncoming("evt_1", '{"n":2}', 1001);
    assert.equal(conflict.outcome, "conflict");
    assert.equal(store.getEvent("evt_1")?.payload, '{"n":1}');
  });

  it("records attempts, DLQ entries, and replay", () => {
    const store = new EventStore();
    store.recordIncoming("evt_poison", '{"bad":true}', 1000);
    store.recordAttempt("evt_poison", {
      atMs: 1001,
      statusCode: 400,
      outcome: "non_retryable",
      reason: "client_error",
    });
    const entry = store.moveToDlq("evt_poison", "non_retryable_http_400", 1002);
    assert.equal(store.listDlq().length, 1);
    assert.equal(store.getEvent("evt_poison")?.status, "dead_letter");

    const replayed = store.replayDlq(entry.id, 1003);
    assert.equal(replayed.record.status, "accepted");
    assert.equal(store.listDlq().length, 0);
  });

  it("exports and loads a JSON snapshot", () => {
    const store = new EventStore();
    store.recordIncoming("evt_snap", '{"ok":true}', 2000);
    const dir = mkdtempSync(join(tmpdir(), "wh-store-"));
    const path = join(dir, "snapshot.json");
    store.writeSnapshotFile(path, 2001);

    const restored = new EventStore();
    restored.loadSnapshotFile(path);
    assert.equal(restored.getEvent("evt_snap")?.payload, '{"ok":true}');
    assert.equal(restored.exportSnapshot(2002).version, 1);
  });

  it("fingerprints distinct invalid-UTF-8 buffers as a conflict under the same key", () => {
    const store = new EventStore();
    const first = Buffer.from([0x80]);
    const second = Buffer.from([0x81]);
    assert.equal(first.toString("utf8"), second.toString("utf8"));
    assert.notEqual(fingerprintPayload(first), fingerprintPayload(second));

    const accepted = store.recordIncoming("evt_bin", first, 1000);
    assert.equal(accepted.outcome, "accepted");
    assert.equal(accepted.record.payloadHash, fingerprintPayload(first));

    const conflict = store.recordIncoming("evt_bin", second, 1001);
    assert.equal(conflict.outcome, "conflict");
    assert.equal(store.getEvent("evt_bin")?.payloadHash, fingerprintPayload(first));

    const duplicate = store.recordIncoming("evt_bin", Buffer.from([0x80]), 1002);
    assert.equal(duplicate.outcome, "duplicate");
  });

  it("fingerprints Uint8Array payloads from the raw bytes", () => {
    const store = new EventStore();
    const first = Uint8Array.from([0x80]);
    const second = Uint8Array.from([0x81]);
    assert.notEqual(fingerprintPayload(first), fingerprintPayload(second));
    assert.equal(store.recordIncoming("evt_u8", first, 1000).outcome, "accepted");
    assert.equal(store.recordIncoming("evt_u8", second, 1001).outcome, "conflict");
  });
});
