#!/usr/bin/env node
/**
 * Worker CLI: `node worker.js run --job <jobDir>`.
 *
 * Exit codes: 0 ok, 2 invalid input, 3 budget exceeded, 4 tool failure, 5 cancelled
 * (SIGTERM / SIGINT / `<jobDir>/cancel`). stdout carries bounded JSON Lines progress only.
 */
import { realpathSync } from "node:fs";
import { toolJsonSchemas } from "./contracts.js";
import { EXIT, SimulatedCrash } from "./runtime/errors.js";
import { runJob } from "./runtime/runner.js";
import { WORKER_VERSION } from "./version.js";

const USAGE = "usage: worker run --job <jobDir> | worker version | worker contracts";

function fail(msg: string): never {
  process.stderr.write(`${msg}\n${USAGE}\n`);
  process.exit(EXIT.invalidInput);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "version" || cmd === "--version") {
    process.stdout.write(`${JSON.stringify({ worker: WORKER_VERSION, node: process.version })}\n`);
    return EXIT.ok;
  }
  if (cmd === "contracts") {
    process.stdout.write(`${JSON.stringify(toolJsonSchemas())}\n`);
    return EXIT.ok;
  }
  if (cmd !== "run") fail(`unknown command '${String(cmd ?? "").slice(0, 40)}'`);
  let jobDir: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--job" && i + 1 < rest.length) jobDir = rest[++i]!;
    else if (a.startsWith("--job=")) jobDir = a.slice(6);
    else fail(`unexpected argument '${a.slice(0, 40)}'`);
  }
  if (!jobDir) fail("--job is required");

  let reason: string | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (reason) return;
    reason = sig;
    // Steps check for cancellation between units of work; if a step is stuck in native code, give up.
    setTimeout(() => process.exit(EXIT.cancelled), 10_000).unref();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let runnerPath: string | null = null;
  try {
    runnerPath = process.argv[1] ? realpathSync(process.argv[1]) : null;
  } catch {
    runnerPath = null;
  }
  const fault = process.env["BP_WORKER_FAULT_AFTER_STEP"];
  try {
    const out = await runJob(jobDir, {
      sink: (line) => process.stdout.write(line),
      cancel: { reason: () => reason },
      runnerPath,
      ...(fault ? { faultAfterStep: fault } : {}),
      log: (m) => process.stderr.write(`${m}\n`),
    });
    return out.exitCode;
  } catch (e) {
    if (e instanceof SimulatedCrash) {
      process.stderr.write(`${e.message}\n`);
      return 70;
    }
    process.stderr.write(`worker crashed: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.crash;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`worker crashed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = EXIT.crash;
  },
);
