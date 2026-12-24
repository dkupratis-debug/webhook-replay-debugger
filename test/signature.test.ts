import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeHmacSha256Hex,
  parseSignatureHeader,
  signWebhook,
  timingSafeEqualBytes,
  verifyWebhook,
} from "../src/signature.js";

const SECRET = "whsec_test_primary";
const PREVIOUS = "whsec_test_previous";
const PAYLOAD = '{"event_id":"evt_demo_sig_001","fictional":true}';
const NOW = 1_735_689_600;

describe("signature", () => {
  it("signs a Stripe-style timestamped header", () => {
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp: NOW });
    const expected = computeHmacSha256Hex(SECRET, NOW, PAYLOAD);
    assert.equal(header, `t=${NOW},v1=${expected}`);
    assert.match(header, /^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it("verifies a valid signature", () => {
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp: NOW });
    const result = verifyWebhook({
      header,
      payload: PAYLOAD,
      secrets: SECRET,
      nowSeconds: NOW,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.timestamp, NOW);
      assert.equal(result.matchedSecretIndex, 0);
    }
  });

  it("accepts a previous secret during key rotation", () => {
    const header = signWebhook({ secret: PREVIOUS, payload: PAYLOAD, timestamp: NOW });
    const result = verifyWebhook({
      header,
      payload: PAYLOAD,
      secrets: [SECRET, PREVIOUS],
      nowSeconds: NOW,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.matchedSecretIndex, 1);
    }
  });

  it("returns missing_header when the header is absent", () => {
    const result = verifyWebhook({
      header: undefined,
      payload: PAYLOAD,
      secrets: SECRET,
      nowSeconds: NOW,
    });
    assert.deepEqual(result, { ok: false, reason: "missing_header" });
  });

  it("returns malformed_header for garbage input", () => {
    for (const header of ["", "v1=abcd", "t=notanumber,v1=" + "a".repeat(64), "t=123,v1=zz"]) {
      const result = verifyWebhook({
        header,
        payload: PAYLOAD,
        secrets: SECRET,
        nowSeconds: NOW,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.reason, header.trim() === "" ? "missing_header" : "malformed_header");
      }
    }
  });

  it("rejects expired timestamps after a valid signature", () => {
    const timestamp = NOW - 301;
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp });
    const result = verifyWebhook({
      header,
      payload: PAYLOAD,
      secrets: SECRET,
      nowSeconds: NOW,
      toleranceSeconds: 300,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "timestamp_expired");
    }
  });

  it("rejects future timestamps outside the tolerance window", () => {
    const timestamp = NOW + 301;
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp });
    const result = verifyWebhook({
      header,
      payload: PAYLOAD,
      secrets: SECRET,
      nowSeconds: NOW,
      toleranceSeconds: 300,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "timestamp_future");
    }
  });

  it("returns invalid_signature for a tampered payload", () => {
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp: NOW });
    const result = verifyWebhook({
      header,
      payload: PAYLOAD + " ",
      secrets: SECRET,
      nowSeconds: NOW,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "invalid_signature");
    }
  });

  it("does not throw on length-mismatched comparisons", () => {
    assert.equal(timingSafeEqualBytes(Buffer.from("abcd"), Buffer.from("ab")), false);
    assert.equal(timingSafeEqualBytes(Buffer.alloc(0), Buffer.alloc(0)), true);
    const header = `t=${NOW},v1=${"ab".repeat(32)}`;
    const parsed = parseSignatureHeader(header);
    assert.notEqual(parsed, null);
    const result = verifyWebhook({
      header,
      payload: PAYLOAD,
      secrets: SECRET,
      nowSeconds: NOW,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "invalid_signature");
    }
  });

  it("parses multiple v1 signatures", () => {
    const digest = computeHmacSha256Hex(SECRET, NOW, PAYLOAD);
    const parsed = parseSignatureHeader(`t=${NOW},v1=${digest},v1=${"11".repeat(32)}`);
    assert.deepEqual(parsed, { timestamp: NOW, signatures: [digest, "11".repeat(32)] });
  });
});
