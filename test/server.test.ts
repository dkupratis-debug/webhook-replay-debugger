import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startServer } from "../src/server.js";
import { signWebhook } from "../src/signature.js";

const SECRET = "whsec_demo_fictional_primary";

async function withServer(
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const running = await startServer({ port: 0, secrets: [SECRET] });
  try {
    await fn(`http://127.0.0.1:${running.port}`);
  } finally {
    await running.close();
  }
}

describe("server", () => {
  it("refuses to bind a non-loopback host", async () => {
    await assert.rejects(() => startServer({ host: "0.0.0.0", port: 0 }), /loopback/);
  });

  it("serves the workbench on loopback", async () => {
    await withServer(async (base) => {
      const response = await fetch(`${base}/`);
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.match(html, /Webhook Replay Debugger/);
      assert.equal(html.includes("cdn."), false);
    });
  });

  it("accepts a signed webhook, treats duplicates as 200, and conflicts as 409", async () => {
    await withServer(async (base) => {
      const payload = JSON.stringify({
        event_id: "evt_demo_http_001",
        type: "invoice.paid",
        fictional: true,
      });
      const header = signWebhook({ secret: SECRET, payload });

      const first = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": header,
          "Idempotency-Key": "evt_demo_http_001",
        },
        body: payload,
      });
      assert.equal(first.status, 200);
      const firstBody = (await first.json()) as { outcome: string };
      assert.equal(firstBody.outcome, "accepted");

      const duplicate = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": header,
          "Idempotency-Key": "evt_demo_http_001",
        },
        body: payload,
      });
      assert.equal(duplicate.status, 200);
      const duplicateBody = (await duplicate.json()) as { outcome: string };
      assert.equal(duplicateBody.outcome, "duplicate");

      const mutated = JSON.stringify({
        event_id: "evt_demo_http_001",
        type: "invoice.paid",
        fictional: true,
        tampered: true,
      });
      const conflictHeader = signWebhook({ secret: SECRET, payload: mutated });
      const conflict = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": conflictHeader,
          "Idempotency-Key": "evt_demo_http_001",
        },
        body: mutated,
      });
      assert.equal(conflict.status, 409);

      const events = await fetch(`${base}/api/events`);
      assert.equal(events.status, 200);
      const listed = (await events.json()) as { events: Array<{ eventId: string }> };
      assert.equal(listed.events.some((event) => event.eventId === "evt_demo_http_001"), true);
    });
  });

  it("rejects an invalid signature with 401", async () => {
    await withServer(async (base) => {
      const payload = '{"event_id":"evt_demo_http_bad","fictional":true}';
      const response = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": `t=${Math.floor(Date.now() / 1000)},v1=${"ab".repeat(32)}`,
        },
        body: payload,
      });
      assert.equal(response.status, 401);
      const body = (await response.json()) as { reason: string };
      assert.equal(body.reason, "invalid_signature");
    });
  });

  it("dead-letters a forced 400 and replays it from the DLQ", async () => {
    await withServer(async (base) => {
      const payload = JSON.stringify({
        event_id: "evt_demo_http_dlq",
        fictional: true,
      });
      const header = signWebhook({ secret: SECRET, payload });
      const failed = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": header,
          "X-Debug-Force-Status": "400",
        },
        body: payload,
      });
      assert.equal(failed.status, 422);
      const failedBody = (await failed.json()) as { dlqId: string; outcome: string };
      assert.equal(failedBody.outcome, "dead_letter");

      const dlq = await fetch(`${base}/api/dlq`);
      const entries = (await dlq.json()) as { entries: Array<{ id: string }> };
      assert.equal(entries.entries.length, 1);

      const replay = await fetch(`${base}/api/dlq/${failedBody.dlqId}/replay`, {
        method: "POST",
      });
      assert.equal(replay.status, 200);
      const replayBody = (await replay.json()) as { replayed: boolean; outcome: string };
      assert.equal(replayBody.replayed, true);
      assert.equal(replayBody.outcome, "accepted");

      const after = await fetch(`${base}/api/dlq`);
      const afterBody = (await after.json()) as { entries: unknown[] };
      assert.equal(afterBody.entries.length, 0);

      const events = await fetch(`${base}/api/events`);
      const listed = (await events.json()) as {
        events: Array<{ eventId: string; status: string }>;
      };
      const record = listed.events.find((event) => event.eventId === "evt_demo_http_dlq");
      assert.equal(record?.status, "delivered");
    });
  });

  it("rejects invalid X-Debug-Force-Status before recording so a corrected retry is accepted", async () => {
    await withServer(async (base) => {
      const payload = JSON.stringify({
        event_id: "evt_demo_http_force_invalid",
        fictional: true,
      });
      const header = signWebhook({ secret: SECRET, payload });

      const invalid = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": header,
          "Idempotency-Key": "evt_demo_http_force_invalid",
          "X-Debug-Force-Status": "nope",
        },
        body: payload,
      });
      assert.equal(invalid.status, 400);
      const invalidBody = (await invalid.json()) as { error: string };
      assert.equal(invalidBody.error, "invalid_force_status");

      const eventsAfterReject = await fetch(`${base}/api/events`);
      const rejectedList = (await eventsAfterReject.json()) as {
        events: Array<{ eventId: string }>;
      };
      assert.equal(
        rejectedList.events.some((event) => event.eventId === "evt_demo_http_force_invalid"),
        false,
      );

      const retry = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Webhook-Signature": header,
          "Idempotency-Key": "evt_demo_http_force_invalid",
        },
        body: payload,
      });
      assert.equal(retry.status, 200);
      const retryBody = (await retry.json()) as { outcome: string };
      assert.equal(retryBody.outcome, "accepted");
    });
  });

  it("conflicts distinct invalid-UTF-8 payloads that share an Idempotency-Key", async () => {
    await withServer(async (base) => {
      const firstPayload = Buffer.from([0x80]);
      const secondPayload = Buffer.from([0x81]);
      const firstHeader = signWebhook({ secret: SECRET, payload: firstPayload });
      const secondHeader = signWebhook({ secret: SECRET, payload: secondPayload });

      const first = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "X-Webhook-Signature": firstHeader,
          "Idempotency-Key": "evt_demo_http_binary_conflict",
        },
        body: firstPayload,
      });
      assert.equal(first.status, 200);
      const firstBody = (await first.json()) as { outcome: string };
      assert.equal(firstBody.outcome, "accepted");

      const conflict = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "X-Webhook-Signature": secondHeader,
          "Idempotency-Key": "evt_demo_http_binary_conflict",
        },
        body: secondPayload,
      });
      assert.equal(conflict.status, 409);
      const conflictBody = (await conflict.json()) as { outcome: string; error: string };
      assert.equal(conflictBody.outcome, "conflict");
      assert.equal(conflictBody.error, "payload_conflict");
    });
  });
});
