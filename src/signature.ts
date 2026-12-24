import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_TOLERANCE_SECONDS = 300;
export const SIGNATURE_HEADER_NAME = "X-Webhook-Signature";

export type VerifyFailureReason =
  | "missing_header"
  | "malformed_header"
  | "timestamp_expired"
  | "timestamp_future"
  | "invalid_signature";

export interface SignWebhookInput {
  secret: string;
  payload: string | Buffer;
  timestamp?: number;
}

export interface VerifyWebhookInput {
  header: string | undefined | null;
  payload: string | Buffer;
  secrets: string | readonly string[];
  toleranceSeconds?: number;
  nowSeconds?: number;
}

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export type VerifyWebhookResult =
  | {
      ok: true;
      timestamp: number;
      matchedSecretIndex: number;
    }
  | {
      ok: false;
      reason: VerifyFailureReason;
      timestamp?: number;
    };

const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const UNIX_SECONDS = /^(0|[1-9][0-9]*)$/;

export function payloadToBuffer(payload: string | Buffer): Buffer {
  return Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
}

export function computeHmacSha256Hex(
  secret: string,
  timestamp: number,
  payload: string | Buffer,
): string {
  const body = payloadToBuffer(payload);
  const signed = Buffer.concat([
    Buffer.from(`${timestamp}.`, "utf8"),
    body,
  ]);
  return createHmac("sha256", secret).update(signed).digest("hex");
}

export function signWebhook(input: SignWebhookInput): string {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(timestamp) || timestamp < 0) {
    throw new Error("timestamp must be a non-negative integer (unix seconds)");
  }
  if (input.secret.length === 0) {
    throw new Error("secret must be a non-empty string");
  }
  const digest = computeHmacSha256Hex(input.secret, timestamp, input.payload);
  return `t=${timestamp},v1=${digest}`;
}

export function parseSignatureHeader(
  header: string,
): ParsedSignatureHeader | null {
  const trimmed = header.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const parts = trimmed.split(",");
  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part.length === 0) {
      return null;
    }
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) {
      return null;
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key.length === 0 || value.length === 0) {
      return null;
    }

    if (key === "t") {
      if (timestamp !== undefined || !UNIX_SECONDS.test(value)) {
        return null;
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        return null;
      }
      timestamp = parsed;
      continue;
    }

    if (key === "v1") {
      if (!HEX_SHA256.test(value)) {
        return null;
      }
      signatures.push(value.toLowerCase());
      continue;
    }

    // Unknown scheme keys are ignored so future versions can coexist.
  }

  if (timestamp === undefined || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

/**
 * Compare two buffers without leaking length via thrown errors.
 * Length mismatches still execute a dummy timingSafeEqual against `a`.
 */
export function timingSafeEqualBytes(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    if (a.length > 0) {
      timingSafeEqual(a, a);
    }
    return false;
  }
  if (a.length === 0) {
    return true;
  }
  return timingSafeEqual(a, b);
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (!HEX_SHA256.test(a) || !HEX_SHA256.test(b)) {
    const left = Buffer.from(a, "utf8");
    const right = Buffer.from(b, "utf8");
    timingSafeEqualBytes(left, right);
    return false;
  }
  return timingSafeEqualBytes(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function normalizeSecrets(secrets: string | readonly string[]): string[] {
  const list = typeof secrets === "string" ? [secrets] : [...secrets];
  return list.filter((secret) => secret.length > 0);
}

export function verifyWebhook(input: VerifyWebhookInput): VerifyWebhookResult {
  if (input.header === undefined || input.header === null || input.header.trim() === "") {
    return { ok: false, reason: "missing_header" };
  }

  const parsed = parseSignatureHeader(input.header);
  if (parsed === null) {
    return { ok: false, reason: "malformed_header" };
  }

  const secrets = normalizeSecrets(input.secrets);
  if (secrets.length === 0) {
    return { ok: false, reason: "invalid_signature", timestamp: parsed.timestamp };
  }

  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    return { ok: false, reason: "malformed_header", timestamp: parsed.timestamp };
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  let matchedSecretIndex = -1;
  for (let secretIndex = 0; secretIndex < secrets.length; secretIndex += 1) {
    const secret = secrets[secretIndex];
    if (secret === undefined) {
      continue;
    }
    const expected = computeHmacSha256Hex(secret, parsed.timestamp, input.payload);
    let secretMatched = false;
    for (const candidate of parsed.signatures) {
      if (timingSafeEqualHex(expected, candidate)) {
        secretMatched = true;
      }
    }
    if (secretMatched && matchedSecretIndex === -1) {
      matchedSecretIndex = secretIndex;
    }
  }

  if (matchedSecretIndex === -1) {
    return { ok: false, reason: "invalid_signature", timestamp: parsed.timestamp };
  }

  if (parsed.timestamp > now + tolerance) {
    return { ok: false, reason: "timestamp_future", timestamp: parsed.timestamp };
  }
  if (now - parsed.timestamp > tolerance) {
    return { ok: false, reason: "timestamp_expired", timestamp: parsed.timestamp };
  }

  return {
    ok: true,
    timestamp: parsed.timestamp,
    matchedSecretIndex,
  };
}
