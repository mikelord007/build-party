/**
 * Runs one job: `<jobDir>/job-input.json` -> tool -> `<jobDir>/out/...` + `<jobDir>/job-output.json`.
 *
 * Never evaluates job content as code, never spawns a shell, never touches the network. All file
 * access is confined to the job directory (read/write) and the world mount (read-only).
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { TOOL_REGISTRY } from "../tools/index.js";
import type { ToolEnv } from "../tools/types.js";
import { WORKER_VERSION } from "../version.js";
import { type InlineTerrain, type WorldContext, inlineWorld, loadWorldFromMount } from "../world/world.js";
import { type CancelSource, StateFile, ToolContext } from "./context.js";
import { CancelledError, EXIT, SimulatedCrash, WorkerError, errorClassOf } from "./errors.js";
import { type Sha256, existsConfined, listFiles, readConfined, realRoot, removeConfined, sha256, sweepTemps, writeAtomic } from "./fs.js";
import { JOB_INPUT_NAME, JOB_OUTPUT_NAME, JobInput, type JobErrorReport, OUT_DIR, STATE_NAME, type WorkerJobOutput } from "./job.js";
import { type LineSink, ProgressEmitter } from "./progress.js";
import { mapProcgenError } from "../tools/emit.js";

export interface RunOptions {
  /** JSON Lines sink (stdout in the CLI). */
  sink?: LineSink;
  cancel?: CancelSource;
  /** Test-only: crash (throw SimulatedCrash) right after this step commits. */
  faultAfterStep?: string;
  /** File whose sha256 is reported as the runner hash (default: this module / the bundle). */
  runnerPath?: string | null;
  log?: (msg: string) => void;
}

export interface RunOutcome {
  exitCode: number;
  output: WorkerJobOutput | null;
}

let runnerHashCache: { path: string; hash: Sha256 | null } | null = null;
async function runnerHash(path: string | null): Promise<Sha256 | null> {
  if (!path) return null;
  if (runnerHashCache?.path === path) return runnerHashCache.hash;
  let hash: Sha256 | null = null;
  try {
    hash = sha256(new Uint8Array(await readFile(path)));
  } catch {
    hash = null;
  }
  runnerHashCache = { path, hash };
  return hash;
}

function defaultRunnerPath(): string | null {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return null;
  }
}

function report(e: WorkerError): JobErrorReport {
  return {
    code: e.code,
    class: errorClassOf(e.code),
    message: e.message,
    retryable: e.retryable,
    ...(e.hint ? { hint: e.hint.slice(0, 300) } : {}),
    ...(e.details ? { details: e.details } : {}),
  };
}

function asWorkerError(e: unknown): WorkerError {
  const m = mapProcgenError(e);
  if (m instanceof WorkerError) return m;
  const msg = m instanceof Error ? `${m.name}: ${m.message}` : String(m);
  return new WorkerError("internal", `unexpected worker error: ${msg.slice(0, 300)}`);
}

const NO_CANCEL: CancelSource = { reason: () => null };

export async function runJob(jobDir: string, opts: RunOptions = {}): Promise<RunOutcome> {
  const started = Date.now();
  const sink = opts.sink ?? (() => {});
  let progress = new ProgressEmitter(sink, 400);
  const cancel = opts.cancel ?? NO_CANCEL;
  let root: string;
  try {
    root = await realRoot(jobDir, "job directory");
  } catch (e) {
    const we = asWorkerError(e);
    progress.result("failed", EXIT.invalidInput, we.code);
    return { exitCode: EXIT.invalidInput, output: null };
  }

  // A crash mid-job must not leave a stale manifest that looks complete.
  if (await existsConfined(root, JOB_OUTPUT_NAME).catch(() => false)) await removeConfined(root, JOB_OUTPUT_NAME);

  let jobId = "unknown-job";
  let toolName = "";
  let toolVersion = 0;
  let inputHash: Sha256 | null = null;
  let ctx: ToolContext | null = null;
  const blenderNote: { v: string | null } = { v: null };

  const finish = async (status: WorkerJobOutput["status"], exitCode: number, result: unknown, err: WorkerError | null): Promise<RunOutcome> => {
    // Clean state: no temp files; outputs of committed steps stay for resume.
    await sweepTemps(root, OUT_DIR).catch(() => 0);
    await sweepTemps(root, ".").catch(() => 0);
    const files = status === "ok" && ctx ? [...ctx.outputs] : [];
    if (status === "ok") {
      // Remove stray files under out/ that this run did not produce (e.g. from an older input).
      const keep = new Set(files.map((f) => f.path));
      for (const f of await listFiles(root, OUT_DIR).catch(() => [] as string[])) if (!keep.has(f)) await removeConfined(root, f).catch(() => {});
    }
    const output: WorkerJobOutput = {
      schemaVersion: 1,
      kind: "job-output",
      jobId,
      files,
      status,
      exitCode,
      tool: toolName.slice(0, 40),
      toolVersion,
      ...(result !== undefined ? { result } : {}),
      ...(err ? { error: report(err) } : {}),
      worker: {
        version: WORKER_VERSION,
        runnerSha256: await runnerHash(opts.runnerPath === undefined ? defaultRunnerPath() : opts.runnerPath),
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        blender: blenderNote.v,
      },
      inputSha256: inputHash,
      resumedSteps: ctx ? [...ctx.resumedSteps] : [],
      timings: { totalMs: Date.now() - started, steps: ctx ? ctx.stepTimings.slice(0, 64) : [] },
    };
    await writeAtomic(root, JOB_OUTPUT_NAME, `${JSON.stringify(output, null, 1)}\n`);
    progress.result(status, exitCode, err?.code);
    return { exitCode, output };
  };

  try {
    // --- input ---
    let raw: Uint8Array;
    try {
      raw = await readConfined(root, JOB_INPUT_NAME, 4 * 1024 * 1024);
    } catch (e) {
      const we = asWorkerError(e);
      throw we.code === "inputMissing" ? new WorkerError("invalidInput", "job-input.json is missing") : we.code === "budgetInputBytes" ? new WorkerError("invalidInput", "job-input.json is larger than 4 MiB") : we;
    }
    inputHash = sha256(raw);
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      throw new WorkerError("invalidInput", "job-input.json is not UTF-8 JSON");
    }
    const maybeId = (json as { jobId?: unknown } | null)?.jobId;
    if (typeof maybeId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(maybeId)) jobId = maybeId;
    const parsed = JobInput.safeParse(json);
    if (!parsed.success) {
      throw new WorkerError("invalidInput", `job-input.json is invalid: ${z.prettifyError(parsed.error).slice(0, 400)}`, {
        details: { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message.slice(0, 160) })) },
      });
    }
    const input = parsed.data;
    jobId = input.jobId;
    toolName = input.tool;
    toolVersion = input.toolVersion;
    progress = new ProgressEmitter(sink, input.limits.maxProgressLines);

    const tool = TOOL_REGISTRY[input.tool as keyof typeof TOOL_REGISTRY];
    if (!tool || !Object.hasOwn(TOOL_REGISTRY, input.tool)) {
      throw new WorkerError("unknownTool", `unknown tool '${input.tool.slice(0, 40)}'`, { details: { tools: Object.keys(TOOL_REGISTRY) } });
    }
    if (tool.version !== input.toolVersion) {
      throw new WorkerError("toolVersionMismatch", `tool ${tool.name} is version ${tool.version}, job asked for ${input.toolVersion}`, { details: { available: tool.version } });
    }
    const args = tool.args.safeParse(input.args);
    if (!args.success) {
      throw new WorkerError("invalidInput", `invalid ${tool.name} args: ${z.prettifyError(args.error).slice(0, 400)}`, {
        details: { issues: args.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message.slice(0, 160) })) },
      });
    }

    // --- state (resume) ---
    await sweepTemps(root, OUT_DIR);
    await sweepTemps(root, ".");
    let state: StateFile | null = null;
    if (await existsConfined(root, STATE_NAME)) {
      try {
        const s = StateFile.safeParse(JSON.parse(new TextDecoder().decode(await readConfined(root, STATE_NAME, 8 * 1024 * 1024))));
        state = s.success ? s.data : null;
      } catch {
        state = null;
      }
    }
    ctx = new ToolContext({
      jobDir: root,
      input,
      inputSha256: inputHash,
      toolVersion: tool.version,
      workerVersion: WORKER_VERSION,
      progress,
      cancel,
      state,
      startedAt: started,
      ...(opts.faultAfterStep ? { faultAfterStep: opts.faultAfterStep } : {}),
      ...(opts.log ? { log: opts.log } : {}),
    });
    ctx.checkpointSync();

    let worldP: Promise<WorldContext> | null = null;
    const env: ToolEnv = {
      world: (inline?: z.output<typeof InlineTerrain>) => {
        worldP ??= input.worldRef ? loadWorldFromMount(input.worldRef, input.limits.maxInputBytes) : Promise.resolve(inlineWorld(inline));
        return worldP;
      },
      noteBlender: (v) => {
        blenderNote.v = v;
      },
    };
    const result = await tool.run(ctx, args.data, env);
    ctx.checkpointSync();
    const checked = tool.result.safeParse(result);
    if (!checked.success) throw new WorkerError("internal", `tool ${tool.name} produced a result that fails its schema: ${z.prettifyError(checked.error).slice(0, 300)}`);
    return await finish("ok", EXIT.ok, checked.data, null);
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e;
    const we = asWorkerError(e);
    if (we instanceof CancelledError || we.code === "cancelled") return finish("cancelled", EXIT.cancelled, undefined, we);
    return finish("failed", we.exitCode, undefined, we);
  }
}
