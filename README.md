# Webhook Replay Debugger

A defensive, local-first toolkit for inspecting **webhook HMAC signatures**, **replay windows**, **idempotency**, and **retry / dead-letter** behavior. It is written in strict TypeScript for Node.js 20+ and uses only Node.js built-in modules at runtime.

This repository is a portfolio project for software engineering, support engineering, and QA automation. Demo payloads and events are fictional. There is no hosted demo.

## Demo

![Looping demo of the local webhook-replay-debugger CLI and 127.0.0.1 workbench: signing and verifying a fictional webhook, accepting a first delivery (200 accepted), replaying a duplicate (200 duplicate), rejecting a conflicting payload (409 conflict), exhausting 503 retries into the dead-letter queue, inspecting and replaying the DLQ entry, and running the flaky-503-recovery CLI scenario.](assets/demo.gif)

Recorded from the local `127.0.0.1` server and CLI using fictional demo payloads and secrets. For reduced-motion viewing, use the static poster: [assets/demo-poster.png](assets/demo-poster.png).

## Features

- Stripe-style `X-Webhook-Signature` headers: `t=<unix_seconds>,v1=<hex_hmac_sha256>` over `${timestamp}.${rawBody}`
- Constant-time verification with `crypto.timingSafeEqual`, including length-mismatch handling
- Configurable replay tolerance (default 300 seconds) and explicit failure reasons
- Key rotation across an array of active and previous secrets
- Idempotency store keyed by event ID / `Idempotency-Key` plus SHA-256 payload fingerprint
- Outcomes: `accepted`, `duplicate` (safe 200), `conflict` (409)
- Deterministic retry backoff with seeded, full, and decorrelated jitter
- HTTP classification: 2xx delivered, 429/5xx/timeout retryable (`Retry-After` supported), other 4xx to DLQ
- CLI for `sign`, `verify`, `simulate`, and `serve`
- Local workbench UI bound to `127.0.0.1`

## Requirements

- Node.js 20 or newer
- npm

## Quickstart

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Sign and verify a fictional payload:

```bash
payload='{"event_id":"evt_demo_invoice_paid","type":"invoice.paid","fictional":true}'
header=$(node dist/cli.js sign --secret whsec_demo_fictional_primary --payload "$payload")
node dist/cli.js verify --secret whsec_demo_fictional_primary --payload "$payload" --header "$header"
```

Run an offline scenario:

```bash
node dist/cli.js simulate flaky-503-recovery
node dist/cli.js simulate poison-dlq --json
```

Start the local receiver and workbench:

```bash
node dist/cli.js serve
# open http://127.0.0.1:4100
```

## CLI

| Command | Purpose | Exit codes |
| --- | --- | --- |
| `sign` | Create `t=...,v1=...` for a payload and secret | `0` success, `2` usage error |
| `verify` | Check a header against payload, secret(s), and `--tolerance` | `0` valid, `1` invalid/rejected, `2` usage error |
| `simulate` | Run `happy-path`, `stale-replay`, `duplicate-delivery`, `payload-conflict`, `flaky-503-recovery`, or `poison-dlq` | `0` scenario passed, `1` failed, `2` usage error |
| `serve` | Start the demo receiver and workbench on `127.0.0.1` (default port `4100`) | stays running until stopped |

`verify` accepts repeated `--secret` flags for key rotation and `--json` for machine-readable output.

`serve` refuses non-loopback hosts. Optional `--secret` flags override the fictional demo secret.

## Local workbench

The workbench is a self-contained HTML/CSS/JS page with no external CDN. From the browser you can:

- Sign a payload and `POST /webhook`
- Send a stale replay (timestamp one hour in the past)
- Force a handler status such as `400` or `503` to exercise DLQ routing
- Inspect `/api/events` and replay DLQ entries
- Run the same offline scenarios as the CLI

Rendered event IDs and DLQ fields are inserted with DOM `textContent`, not raw HTML.

Useful local endpoints:

- `POST /webhook` — verify signature, apply idempotency, record delivery
- `GET /api/events` — list stored events
- `GET /api/dlq` — list dead-letter entries
- `POST /api/dlq/:id/replay` — replay a DLQ entry
- `POST /api/sign` and `POST /api/verify` — helpers for the workbench
- `GET /api/snapshot` — export the in-memory store as JSON

`X-Debug-Force-Status` is a **local demo header** that stands in for a downstream handler result. It is not part of a production webhook contract.

## Architecture

```
src/signature.ts   HMAC-SHA256 sign/verify, header parsing, constant-time compare
src/store.ts       Idempotency decisions, attempts, DLQ, JSON snapshots
src/retry.ts       Backoff math, jitter modes, HTTP classification, Retry-After
src/scenarios.ts   Deterministic fictional delivery timelines
src/server.ts      Loopback HTTP receiver and JSON API
src/workbench.ts   Self-contained UI
src/cli.ts         Command-line entrypoint
```

Verification order:

1. Missing or malformed header
2. Constant-time HMAC check against every configured secret
3. Replay window (`timestamp_expired` / `timestamp_future`) only after a signature match

Idempotency uses the raw payload bytes' SHA-256 digest. A retried delivery with the same event ID and same bytes is a duplicate. The same event ID with different bytes is a conflict and does not overwrite the original record.

Retry delays are computed from attempt number, policy, and a seeded PRNG so support and QA engineers can reproduce the same timeline. The local server records retry delays but does not sleep on the request path; the delay values remain visible on each attempt.

## Tech stack

- TypeScript (`strict`)
- Node.js 20+ built-ins: `node:crypto`, `node:http`, `node:url`, `node:fs`, `node:test`
- Dev-only tooling: `typescript`, `@types/node`

There are zero third-party runtime dependencies.

## Security notes

See [SECURITY.md](SECURITY.md). This tool is a debugger for local inspection. It is not a production webhook gateway.

## Authorship

Built by AI coding agents directed, reviewed, and verified by Dave Kupratis.

## License

MIT. See [LICENSE](LICENSE).
