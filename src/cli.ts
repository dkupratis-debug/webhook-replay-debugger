#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { stdin } from "node:process";
import { fileURLToPath } from "node:url";
import { formatScenarioText, parseScenarioName, runScenario, SCENARIO_NAMES } from "./scenarios.js";
import { DEFAULT_HOST, DEFAULT_PORT, startServer } from "./server.js";
import { DEFAULT_TOLERANCE_SECONDS, signWebhook, verifyWebhook } from "./signature.js";

export type CliExitCode = 0 | 1 | 2;

export interface CliIo {
  stdout: { write: (chunk: string) => void };
  stderr: { write: (chunk: string) => void };
  stdinText?: string;
}

interface ParsedArgs {
  command: string | undefined;
  flags: Map<string, string[]>;
  bools: Set<string>;
  positionals: string[];
}

const BOOLEAN_FLAGS = new Set(["json", "help", "h"]);

export function parseArgv(argv: string[]): ParsedArgs {
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  let command: string | undefined;

  const args = [...argv];
  if (args[0] !== undefined && !args[0].startsWith("-")) {
    command = args.shift();
  }

  while (args.length > 0) {
    const token = args.shift();
    if (token === undefined) {
      break;
    }
    if (token === "--") {
      positionals.push(...args);
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);
      if (BOOLEAN_FLAGS.has(name)) {
        bools.add(name);
        continue;
      }
      const value = eq === -1 ? args.shift() : body.slice(eq + 1);
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`missing value for --${name}`);
      }
      const existing = flags.get(name) ?? [];
      existing.push(value);
      flags.set(name, existing);
      continue;
    }
    if (token.startsWith("-") && token.length === 2) {
      const name = token.slice(1);
      if (name === "h") {
        bools.add("help");
        continue;
      }
      throw new Error(`unknown flag: ${token}`);
    }
    positionals.push(token);
  }

  return { command, flags, bools, positionals };
}

function flag(parsed: ParsedArgs, name: string): string | undefined {
  return parsed.flags.get(name)?.at(-1);
}

function flagAll(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function usage(): string {
  return `webhook-replay-debugger — HMAC signatures, idempotency, retry/DLQ

Usage:
  webhook-replay-debugger sign --secret SECRET --payload JSON [--timestamp UNIX]
  webhook-replay-debugger verify --secret SECRET [--secret PREVIOUS] --payload JSON --header HEADER [--tolerance 300] [--json]
  webhook-replay-debugger simulate <${SCENARIO_NAMES.join("|")}> [--json]
  webhook-replay-debugger serve [--port 4100] [--host 127.0.0.1]

Exit codes: 0 success/valid, 1 invalid or rejected, 2 usage error
`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolvePayload(parsed: ParsedArgs, io: CliIo): Promise<string> {
  const payload = flag(parsed, "payload");
  if (payload !== undefined) {
    return payload;
  }
  const file = flag(parsed, "file");
  if (file !== undefined) {
    return readFileSync(file, "utf8");
  }
  if (io.stdinText !== undefined) {
    return io.stdinText;
  }
  if (!stdin.isTTY) {
    return readStdin();
  }
  throw new Error("payload required via --payload, --file, or stdin");
}

function writeJson(io: CliIo, value: unknown): void {
  io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export async function runCli(argv: string[], io: CliIo = defaultIo()): Promise<CliExitCode> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(argv);
  } catch (error: unknown) {
    io.stderr.write(`${error instanceof Error ? error.message : "invalid arguments"}\n`);
    io.stderr.write(usage());
    return 2;
  }

  if (parsed.bools.has("help") || parsed.command === undefined || parsed.command === "help") {
    io.stdout.write(usage());
    return parsed.command === undefined && !parsed.bools.has("help") ? 2 : 0;
  }

  try {
    switch (parsed.command) {
      case "sign":
        return await cmdSign(parsed, io);
      case "verify":
        return await cmdVerify(parsed, io);
      case "simulate":
        return cmdSimulate(parsed, io);
      case "serve":
        return await cmdServe(parsed, io);
      default:
        io.stderr.write(`unknown command: ${parsed.command}\n`);
        io.stderr.write(usage());
        return 2;
    }
  } catch (error: unknown) {
    io.stderr.write(`${error instanceof Error ? error.message : "command failed"}\n`);
    return 2;
  }
}

async function cmdSign(parsed: ParsedArgs, io: CliIo): Promise<CliExitCode> {
  const secret = flag(parsed, "secret");
  if (secret === undefined) {
    io.stderr.write("sign requires --secret\n");
    return 2;
  }
  const payload = await resolvePayload(parsed, io);
  const timestampRaw = flag(parsed, "timestamp");
  const timestamp = timestampRaw === undefined ? undefined : Number(timestampRaw);
  if (timestampRaw !== undefined && (!Number.isInteger(timestamp) || (timestamp ?? -1) < 0)) {
    io.stderr.write("--timestamp must be a non-negative integer\n");
    return 2;
  }
  const header = signWebhook({
    secret,
    payload,
    ...(timestamp !== undefined ? { timestamp } : {}),
  });
  if (parsed.bools.has("json")) {
    writeJson(io, { header, timestamp: timestamp ?? null });
  } else {
    io.stdout.write(`${header}\n`);
  }
  return 0;
}

async function cmdVerify(parsed: ParsedArgs, io: CliIo): Promise<CliExitCode> {
  const secrets = flagAll(parsed, "secret");
  const header = flag(parsed, "header");
  if (secrets.length === 0 || header === undefined) {
    io.stderr.write("verify requires --secret and --header\n");
    return 2;
  }
  const payload = await resolvePayload(parsed, io);
  const toleranceRaw = flag(parsed, "tolerance");
  const tolerance = toleranceRaw === undefined ? DEFAULT_TOLERANCE_SECONDS : Number(toleranceRaw);
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    io.stderr.write("--tolerance must be a non-negative number\n");
    return 2;
  }

  const result = verifyWebhook({
    header,
    payload,
    secrets,
    toleranceSeconds: tolerance,
  });

  if (parsed.bools.has("json")) {
    writeJson(io, result);
  } else if (result.ok) {
    io.stdout.write(`valid timestamp=${result.timestamp} secret_index=${result.matchedSecretIndex}\n`);
  } else {
    io.stdout.write(`invalid reason=${result.reason}\n`);
  }
  return result.ok ? 0 : 1;
}

function cmdSimulate(parsed: ParsedArgs, io: CliIo): CliExitCode {
  const nameRaw = parsed.positionals[0] ?? flag(parsed, "scenario");
  if (nameRaw === undefined) {
    io.stderr.write(`simulate requires a scenario: ${SCENARIO_NAMES.join(", ")}\n`);
    return 2;
  }
  const name = parseScenarioName(nameRaw);
  if (name === null) {
    io.stderr.write(`unknown scenario: ${nameRaw}\n`);
    return 2;
  }
  const result = runScenario(name);
  if (parsed.bools.has("json")) {
    writeJson(io, result);
  } else {
    io.stdout.write(formatScenarioText(result));
  }
  return result.ok ? 0 : 1;
}

async function cmdServe(parsed: ParsedArgs, io: CliIo): Promise<CliExitCode> {
  const host = flag(parsed, "host") ?? DEFAULT_HOST;
  const portRaw = flag(parsed, "port");
  const port = portRaw === undefined ? DEFAULT_PORT : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    io.stderr.write("--port must be an integer between 0 and 65535\n");
    return 2;
  }

  const secrets = flagAll(parsed, "secret");
  const running = await startServer({
    host,
    port,
    ...(secrets.length > 0 ? { secrets } : {}),
  });
  io.stdout.write(`listening on http://${running.host}:${running.port}\n`);
  io.stdout.write("workbench: open the URL above in a browser (loopback only)\n");

  await new Promise<void>((resolve) => {
    const stop = () => {
      void running.close().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

function defaultIo(): CliIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
