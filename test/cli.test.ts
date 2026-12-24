import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.js";
import { signWebhook } from "../src/signature.js";

const PAYLOAD = '{"event_id":"evt_demo_cli_001","fictional":true}';
const SECRET = "whsec_cli_test";
const NOW = Math.floor(Date.now() / 1000);

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk: string) => { stdout += chunk; } },
      stderr: { write: (chunk: string) => { stderr += chunk; } },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("cli", () => {
  it("signs a payload", async () => {
    const cap = capture();
    const code = await runCli(
      ["sign", "--secret", SECRET, "--payload", PAYLOAD, "--timestamp", String(NOW)],
      cap.io,
    );
    assert.equal(code, 0);
    assert.equal(cap.stdout().trim(), signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp: NOW }));
  });

  it("verifies a valid header with exit 0", async () => {
    const header = signWebhook({ secret: SECRET, payload: PAYLOAD, timestamp: NOW });
    const cap = capture();
    const code = await runCli(
      ["verify", "--secret", SECRET, "--payload", PAYLOAD, "--header", header, "--json"],
      cap.io,
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.stdout()) as { ok: boolean };
    assert.equal(parsed.ok, true);
  });

  it("returns exit 1 for an invalid signature", async () => {
    const cap = capture();
    const code = await runCli(
      [
        "verify",
        "--secret",
        SECRET,
        "--payload",
        PAYLOAD,
        "--header",
        `t=${NOW},v1=${"00".repeat(32)}`,
      ],
      cap.io,
    );
    assert.equal(code, 1);
    assert.match(cap.stdout(), /invalid_signature/);
  });

  it("returns exit 2 for usage errors", async () => {
    const cap = capture();
    const code = await runCli(["verify", "--payload", PAYLOAD], cap.io);
    assert.equal(code, 2);
  });

  it("runs each offline scenario", async () => {
    for (const scenario of [
      "happy-path",
      "stale-replay",
      "duplicate-delivery",
      "payload-conflict",
      "flaky-503-recovery",
      "poison-dlq",
    ]) {
      const cap = capture();
      const code = await runCli(["simulate", scenario, "--json"], cap.io);
      assert.equal(code, 0, scenario);
      const parsed = JSON.parse(cap.stdout()) as { ok: boolean; scenario: string };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.scenario, scenario);
    }
  });

  it("exposes compiled CLI exit codes", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = join(here, "..", "..", "dist", "cli.js");
    const signed = spawnSync(process.execPath, [
      cli,
      "sign",
      "--secret",
      SECRET,
      "--payload",
      PAYLOAD,
      "--timestamp",
      String(NOW),
    ], { encoding: "utf8" });
    assert.equal(signed.status, 0);
    const header = signed.stdout.trim();

    const verified = spawnSync(process.execPath, [
      cli,
      "verify",
      "--secret",
      SECRET,
      "--payload",
      PAYLOAD,
      "--header",
      header,
    ], { encoding: "utf8" });
    assert.equal(verified.status, 0);

    const rejected = spawnSync(process.execPath, [
      cli,
      "verify",
      "--secret",
      "wrong",
      "--payload",
      PAYLOAD,
      "--header",
      header,
    ], { encoding: "utf8" });
    assert.equal(rejected.status, 1);

    const usage = spawnSync(process.execPath, [cli, "nope"], { encoding: "utf8" });
    assert.equal(usage.status, 2);
  });

  it("runs --help through a webhook-replay-debugger bin symlink", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = join(here, "..", "..", "dist", "cli.js");
    const dir = mkdtempSync(join(tmpdir(), "wh-cli-bin-"));
    const bin = join(dir, "webhook-replay-debugger");
    try {
      symlinkSync(cli, bin);
      const result = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
      assert.equal(result.status, 0);
      assert.match(result.stdout, /Usage:/);
      assert.match(result.stdout, /webhook-replay-debugger sign/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
