export function renderWorkbenchHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Webhook Replay Debugger</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='3' fill='%230f1419'/><rect x='3' y='3' width='10' height='10' rx='2' fill='%235ee0b5'/></svg>" />
  <style>
    :root {
      --bg: #0f1419;
      --panel: #1a222c;
      --ink: #e7eef6;
      --muted: #93a4b5;
      --line: #2b3846;
      --accent: #5ee0b5;
      --warn: #f0b429;
      --bad: #ff6b6b;
      --ok: #5ee0b5;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: "Segoe UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--ink);
    }
    header {
      padding: 1.25rem 1.5rem;
      border-bottom: 1px solid var(--line);
    }
    header h1 { margin: 0 0 0.35rem; font-size: 1.25rem; }
    header p { margin: 0; color: var(--muted); max-width: 70ch; }
    main {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1rem;
      padding: 1rem 1.5rem 2rem;
    }
    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; }
    }
    section {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 10px;
      padding: 1rem;
    }
    h2 { margin: 0 0 0.75rem; font-size: 1rem; }
    label { display: block; font-size: 0.85rem; color: var(--muted); margin: 0.5rem 0 0.25rem; }
    input, textarea, select, button {
      font: inherit;
      color: var(--ink);
    }
    input, textarea, select {
      width: 100%;
      background: #10161d;
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 0.5rem 0.6rem;
    }
    textarea { min-height: 8rem; font-family: var(--mono); font-size: 0.85rem; }
    .row { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.75rem; }
    button {
      background: #243140;
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 0.45rem 0.75rem;
      cursor: pointer;
    }
    button.primary { background: #1d4a3c; border-color: #2f7a62; }
    pre, .log {
      background: #10161d;
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 0.75rem;
      overflow: auto;
      font-family: var(--mono);
      font-size: 0.8rem;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .muted { color: var(--muted); }
    .ok { color: var(--ok); }
    .bad { color: var(--bad); }
    table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
    th, td { text-align: left; padding: 0.4rem; border-bottom: 1px solid var(--line); vertical-align: top; }
    .full { grid-column: 1 / -1; }
  </style>
</head>
<body>
  <header>
    <h1>Webhook Replay Debugger</h1>
    <p>Local workbench for HMAC signatures, replay windows, idempotency, retries, and DLQ inspection. Demo payloads are fictional. Bound to this machine only.</p>
  </header>
  <main>
    <section>
      <h2>Sign and send</h2>
      <label for="secret">Secret</label>
      <input id="secret" value="whsec_demo_fictional_primary" autocomplete="off" />
      <label for="eventId">Event ID / Idempotency-Key</label>
      <input id="eventId" value="evt_demo_workbench_001" />
      <label for="payload">Raw JSON payload</label>
      <textarea id="payload">{
  "event_id": "evt_demo_workbench_001",
  "type": "invoice.paid",
  "fictional": true,
  "data": { "invoice_id": "inv_demo_1001", "amount_cents": 4200 }
}</textarea>
      <label for="forceStatus">Simulated handler status (optional)</label>
      <input id="forceStatus" placeholder="e.g. 503, 429, 400, or leave blank for 200" />
      <div class="row">
        <button class="primary" id="sendBtn" type="button">Sign and POST /webhook</button>
        <button id="staleBtn" type="button">Send stale replay</button>
        <button id="refreshBtn" type="button">Refresh events</button>
      </div>
      <label>Last response</label>
      <pre id="sendOut" class="muted">Idle.</pre>
    </section>
    <section>
      <h2>Verify</h2>
      <label for="verifyHeader">X-Webhook-Signature</label>
      <input id="verifyHeader" placeholder="t=...,v1=..." />
      <label for="verifyPayload">Payload</label>
      <textarea id="verifyPayload"></textarea>
      <label for="tolerance">Tolerance seconds</label>
      <input id="tolerance" value="300" />
      <div class="row">
        <button class="primary" id="verifyBtn" type="button">Verify</button>
      </div>
      <pre id="verifyOut" class="muted">Idle.</pre>
    </section>
    <section class="full">
      <h2>Events</h2>
      <div id="events"></div>
    </section>
    <section class="full">
      <h2>Dead-letter queue</h2>
      <div id="dlq"></div>
    </section>
    <section class="full">
      <h2>Offline scenarios</h2>
      <div class="row">
        <button type="button" data-scenario="happy-path">happy-path</button>
        <button type="button" data-scenario="stale-replay">stale-replay</button>
        <button type="button" data-scenario="duplicate-delivery">duplicate-delivery</button>
        <button type="button" data-scenario="payload-conflict">payload-conflict</button>
        <button type="button" data-scenario="flaky-503-recovery">flaky-503-recovery</button>
        <button type="button" data-scenario="poison-dlq">poison-dlq</button>
      </div>
      <pre id="scenarioOut" class="muted">Choose a fictional scenario.</pre>
    </section>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);

    function text(el, value) {
      el.textContent = value;
    }

    async function api(path, options) {
      const response = await fetch(path, options);
      const body = await response.text();
      let parsed = body;
      try { parsed = JSON.parse(body); } catch { /* keep text */ }
      return { status: response.status, body: parsed };
    }

    function renderEvents(events) {
      const root = $("events");
      root.replaceChildren();
      if (!events.length) {
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = "No events yet.";
        root.append(p);
        return;
      }
      const table = document.createElement("table");
      table.innerHTML = "<thead><tr><th>Event ID</th><th>Status</th><th>Hash</th><th>Attempts</th></tr></thead>";
      const tbody = document.createElement("tbody");
      for (const event of events) {
        const tr = document.createElement("tr");
        for (const value of [event.eventId, event.status, event.payloadHash.slice(0, 16) + "…", String(event.attempts.length)]) {
          const td = document.createElement("td");
          td.textContent = value;
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      root.append(table);
    }

    function renderDlq(entries) {
      const root = $("dlq");
      root.replaceChildren();
      if (!entries.length) {
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = "DLQ is empty.";
        root.append(p);
        return;
      }
      const table = document.createElement("table");
      table.innerHTML = "<thead><tr><th>ID</th><th>Event</th><th>Reason</th><th></th></tr></thead>";
      const tbody = document.createElement("tbody");
      for (const entry of entries) {
        const tr = document.createElement("tr");
        for (const value of [entry.id, entry.eventId, entry.reason]) {
          const td = document.createElement("td");
          td.textContent = value;
          tr.append(td);
        }
        const td = document.createElement("td");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Replay";
        btn.addEventListener("click", async () => {
          const result = await api("/api/dlq/" + encodeURIComponent(entry.id) + "/replay", { method: "POST" });
          text($("sendOut"), JSON.stringify(result, null, 2));
          await refresh();
        });
        td.append(btn);
        tr.append(td);
        tbody.append(tr);
      }
      table.append(tbody);
      root.append(table);
    }

    async function refresh() {
      const events = await api("/api/events");
      const dlq = await api("/api/dlq");
      renderEvents(events.body.events || []);
      renderDlq(dlq.body.entries || []);
    }

    function payloadWithEventId(payload, eventId) {
      try {
        const parsed = JSON.parse(payload);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsed.event_id = eventId;
          const next = JSON.stringify(parsed, null, 2);
          $("payload").value = next;
          return next;
        }
      } catch {
        /* keep the raw payload if it is not JSON */
      }
      return payload;
    }

    async function signAndSend(stale) {
      const secret = $("secret").value;
      const eventId = $("eventId").value;
      const payload = payloadWithEventId($("payload").value, eventId);
      const timestamp = stale ? Math.floor(Date.now() / 1000) - 3600 : undefined;
      const signed = await api("/api/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, payload, timestamp }),
      });
      if (signed.status !== 200) {
        text($("sendOut"), JSON.stringify(signed, null, 2));
        return;
      }
      $("verifyHeader").value = signed.body.header;
      $("verifyPayload").value = payload;
      const headers = {
        "content-type": "application/json",
        "X-Webhook-Signature": signed.body.header,
        "Idempotency-Key": eventId,
      };
      const force = $("forceStatus").value.trim();
      if (force) headers["X-Debug-Force-Status"] = force;
      const delivered = await api("/webhook", { method: "POST", headers, body: payload });
      text($("sendOut"), JSON.stringify({ signed: signed.body, delivered }, null, 2));
      await refresh();
    }

    $("sendBtn").addEventListener("click", () => signAndSend(false));
    $("staleBtn").addEventListener("click", () => signAndSend(true));
    $("refreshBtn").addEventListener("click", refresh);
    $("verifyBtn").addEventListener("click", async () => {
      const result = await api("/api/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          header: $("verifyHeader").value,
          payload: $("verifyPayload").value || $("payload").value,
          secrets: [$("secret").value],
          toleranceSeconds: Number($("tolerance").value),
        }),
      });
      text($("verifyOut"), JSON.stringify(result, null, 2));
    });
    for (const button of document.querySelectorAll("[data-scenario]")) {
      button.addEventListener("click", async () => {
        const name = button.getAttribute("data-scenario");
        const result = await api("/api/simulate/" + encodeURIComponent(name));
        text($("scenarioOut"), JSON.stringify(result.body, null, 2));
      });
    }
    refresh();
  </script>
</body>
</html>`;
}
