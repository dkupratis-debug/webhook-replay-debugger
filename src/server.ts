import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { URL } from "node:url";
import { DEFAULT_RETRY_POLICY, classifyHttpOutcome, createRng, nextRetryDelayMs, shouldDeadLetter, type RetryPolicy } from "./retry.js";
import { parseScenarioName, runScenario } from "./scenarios.js";
import { signWebhook, verifyWebhook } from "./signature.js";
import { EventStore } from "./store.js";
import { renderWorkbenchHtml } from "./workbench.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4100;
export const DEFAULT_DEMO_SECRET = "whsec_demo_fictional_primary";

const MAX_BODY_BYTES = 1_000_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export interface ServerOptions {
  host?: string;
  port?: number;
  secrets?: string[];
  store?: EventStore;
  retryPolicy?: RetryPolicy;
  toleranceSeconds?: number;
}

export interface RunningServer {
  server: Server;
  host: string;
  port: number;
  store: EventStore;
  close: () => Promise<void>;
}

interface JsonBody {
  [key: string]: unknown;
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

function send(
  res: ServerResponse,
  status: number,
  body: string,
  contentType: string,
): void {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, `${JSON.stringify(value)}\n`, "application/json; charset=utf-8");
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  send(res, status, html, "text/html; charset=utf-8");
}

function sendText(res: ServerResponse, status: number, text: string): void {
  send(res, status, text, "text/plain; charset=utf-8");
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

function parseJsonObject(raw: string): JsonBody | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as JsonBody;
  } catch {
    return null;
  }
}

function extractEventId(req: IncomingMessage, payload: string): string | null {
  const idempotency = headerValue(req, "idempotency-key");
  if (idempotency !== undefined && idempotency.trim().length > 0) {
    return idempotency.trim();
  }
  const json = parseJsonObject(payload);
  if (json === null) {
    return null;
  }
  const eventId = json["event_id"] ?? json["id"];
  return typeof eventId === "string" && eventId.trim().length > 0 ? eventId.trim() : null;
}

function parseForcedStatuses(header: string | undefined): number[] | null {
  if (header === undefined || header.trim() === "") {
    return null;
  }
  const parts = header.split(",").map((part) => part.trim());
  const statuses: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{3}$/.test(part)) {
      return null;
    }
    statuses.push(Number(part));
  }
  return statuses;
}

export function createDebuggerServer(options: ServerOptions = {}): {
  server: Server;
  store: EventStore;
} {
  const store = options.store ?? new EventStore();
  const secrets = options.secrets ?? [DEFAULT_DEMO_SECRET];
  const policy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
  const toleranceSeconds = options.toleranceSeconds ?? 300;

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "internal_error";
      if (message === "payload_too_large") {
        sendJson(res, 413, { error: "payload_too_large" });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host ?? `${DEFAULT_HOST}:${DEFAULT_PORT}`;
    const url = new URL(req.url ?? "/", `http://${host}`);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/") {
      sendHtml(res, 200, renderWorkbenchHtml());
      return;
    }

    if (method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, bind: "loopback" });
      return;
    }

    if (method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }

    if (method === "GET" && url.pathname === "/api/events") {
      sendJson(res, 200, { events: store.listEvents() });
      return;
    }

    if (method === "GET" && url.pathname === "/api/dlq") {
      sendJson(res, 200, { entries: store.listDlq() });
      return;
    }

    if (method === "GET" && url.pathname === "/api/snapshot") {
      sendJson(res, 200, store.exportSnapshot());
      return;
    }

    const simulateMatch = url.pathname.match(/^\/api\/simulate\/([^/]+)$/);
    if (method === "GET" && simulateMatch !== null) {
      const name = parseScenarioName(decodeURIComponent(simulateMatch[1] ?? ""));
      if (name === null) {
        sendJson(res, 404, { error: "unknown_scenario" });
        return;
      }
      sendJson(res, 200, runScenario(name));
      return;
    }

    const replayMatch = url.pathname.match(/^\/api\/dlq\/([^/]+)\/replay$/);
    if (method === "POST" && replayMatch !== null) {
      const id = decodeURIComponent(replayMatch[1] ?? "");
      try {
        const replayed = store.replayDlq(id);
        const delivered = processAcceptedEvent(store, replayed.record.eventId, [200], policy);
        sendJson(res, 200, { replayed: true, ...delivered });
      } catch {
        sendJson(res, 404, { error: "dlq_not_found", id });
      }
      return;
    }

    if (method === "POST" && url.pathname === "/api/sign") {
      const raw = (await readBody(req)).toString("utf8");
      const json = parseJsonObject(raw);
      if (json === null || typeof json["secret"] !== "string" || typeof json["payload"] !== "string") {
        sendJson(res, 400, { error: "invalid_sign_request" });
        return;
      }
      const timestamp = json["timestamp"];
      try {
        const header = signWebhook({
          secret: json["secret"],
          payload: json["payload"],
          ...(typeof timestamp === "number" ? { timestamp } : {}),
        });
        sendJson(res, 200, { header });
      } catch (error: unknown) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : "sign_failed",
        });
      }
      return;
    }

    if (method === "POST" && url.pathname === "/api/verify") {
      const raw = (await readBody(req)).toString("utf8");
      const json = parseJsonObject(raw);
      if (json === null || typeof json["payload"] !== "string") {
        sendJson(res, 400, { error: "invalid_verify_request" });
        return;
      }
      const header = typeof json["header"] === "string" ? json["header"] : undefined;
      const secretsInput = Array.isArray(json["secrets"])
        ? json["secrets"].filter((item): item is string => typeof item === "string")
        : secrets;
      const tolerance =
        typeof json["toleranceSeconds"] === "number" ? json["toleranceSeconds"] : toleranceSeconds;
      const result = verifyWebhook({
        header,
        payload: json["payload"],
        secrets: secretsInput,
        toleranceSeconds: tolerance,
      });
      sendJson(res, result.ok ? 200 : 401, result);
      return;
    }

    if (method === "POST" && url.pathname === "/webhook") {
      const rawBody = await readBody(req);
      const payload = rawBody.toString("utf8");
      const signature = headerValue(req, "x-webhook-signature");
      const verified = verifyWebhook({
        header: signature,
        payload: rawBody,
        secrets,
        toleranceSeconds,
      });
      if (!verified.ok) {
        sendJson(res, 401, { error: "invalid_signature", reason: verified.reason });
        return;
      }

      const eventId = extractEventId(req, payload);
      if (eventId === null) {
        sendJson(res, 400, { error: "missing_event_id" });
        return;
      }

      const forceStatusHeader = headerValue(req, "x-debug-force-status");
      const forced = parseForcedStatuses(forceStatusHeader);
      if (forceStatusHeader !== undefined && forced === null) {
        sendJson(res, 400, { error: "invalid_force_status" });
        return;
      }

      const decision = store.recordIncoming(eventId, rawBody);
      if (decision.outcome === "duplicate") {
        sendJson(res, 200, {
          outcome: "duplicate",
          eventId,
          status: decision.record.status,
        });
        return;
      }
      if (decision.outcome === "conflict") {
        sendJson(res, 409, {
          outcome: "conflict",
          eventId,
          error: "payload_conflict",
        });
        return;
      }

      const processed = processAcceptedEvent(store, eventId, forced ?? [200], policy);
      sendJson(res, processed.httpStatus, processed);
      return;
    }

    sendText(res, 404, "not found\n");
  }

  return { server, store };
}

function processAcceptedEvent(
  store: EventStore,
  eventId: string,
  statuses: number[],
  policy: RetryPolicy,
): {
  outcome: string;
  eventId: string;
  httpStatus: number;
  attempts: number;
  dlqId?: string;
} {
  const rng = createRng(policy.seed);
  let previousDelay: number | undefined;
  let lastStatus = 200;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    const statusCode = statuses[Math.min(attempt - 1, statuses.length - 1)] ?? 200;
    lastStatus = statusCode;
    const classified = classifyHttpOutcome(statusCode);
    const delay = nextRetryDelayMs(classified, attempt, policy, rng, previousDelay);

    if (classified.kind === "delivered") {
      store.recordAttempt(eventId, {
        atMs: Date.now(),
        statusCode,
        outcome: "delivered",
        reason: classified.reason,
      });
      return {
        outcome: "accepted",
        eventId,
        httpStatus: 200,
        attempts: attempt,
      };
    }

    const attemptOutcome = classified.kind === "non_retryable" ? "non_retryable" : "retryable";
    store.recordAttempt(eventId, {
      atMs: Date.now(),
      statusCode,
      outcome: attemptOutcome,
      reason: classified.reason,
      ...(delay !== undefined ? { delayMs: delay } : {}),
    });

    if (shouldDeadLetter(classified, attempt, policy)) {
      const entry = store.moveToDlq(
        eventId,
        classified.kind === "non_retryable"
          ? `non_retryable_http_${statusCode}`
          : "max_attempts_exhausted",
      );
      return {
        outcome: "dead_letter",
        eventId,
        httpStatus: classified.kind === "non_retryable" ? 422 : 503,
        attempts: attempt,
        dlqId: entry.id,
      };
    }

    previousDelay = delay;
  }

  return {
    outcome: "retrying",
    eventId,
    httpStatus: lastStatus,
    attempts: policy.maxAttempts,
  };
}

export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  const host = options.host ?? DEFAULT_HOST;
  if (!isLoopbackHost(host)) {
    throw new Error(`refusing to bind non-loopback host: ${host}`);
  }
  const port = options.port ?? DEFAULT_PORT;
  const { server, store } = createDebuggerServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;

  return {
    server,
    host,
    port: boundPort,
    store,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  };
}
