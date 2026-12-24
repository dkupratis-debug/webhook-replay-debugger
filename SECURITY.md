# Security

This project is a local webhook debugger. Treat it as a development and support tool.

## Constant-time verification

Signature comparison uses `crypto.timingSafeEqual`. When buffer lengths differ, the verifier still performs a comparison and returns failure instead of throwing. HMAC checks run against every configured secret so key rotation does not skip remaining candidates after the first match.

Invalid signatures are rejected before replay-window results are returned, which avoids leaking timestamp policy to callers that cannot produce a valid HMAC.

## Replay-window defense

Signed headers include a unix timestamp. Verification accepts a configurable tolerance (default 300 seconds). Timestamps older than the window fail with `timestamp_expired`. Timestamps too far in the future fail with `timestamp_future`.

A captured header cannot be reused indefinitely, even if the HMAC is otherwise valid.

## Local-only bind

`serve` binds to `127.0.0.1` by default and refuses non-loopback hosts (`0.0.0.0`, LAN addresses, and similar). The workbench is intended for the same machine as the process.

The demo server can force handler status codes with `X-Debug-Force-Status`. That header exists only for local exercises.

## Payload handling

- Request bodies are capped at 1 MB.
- JSON API responses do not execute payload content.
- Workbench tables write event IDs, hashes, and DLQ reasons with `textContent`.
- `escapeHtml` is available for any HTML interpolation.

Demo secrets such as `whsec_demo_fictional_primary` are public fixtures. Do not reuse them as production credentials.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub private vulnerability reporting for this repository, or by contacting the repository owner. Do not open a public issue for an unpatched security problem.

Include the affected command or endpoint, reproduction steps, and impact. You should receive an acknowledgement after the report is reviewed.
