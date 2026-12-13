/**
 * Tool execution context: confined I/O, budgets, cancellation checkpoints, real progress and the
 * resumable step engine.
 *
 * Steps: `ctx.step(key, label, fn)` runs `fn` with a writer for `out/...` files. When it returns,
 * the step's outputs (path, sha256, size, kind, deps) and its JSON data are committed to
 * `state.json` (atomic). On a rerun with the same input (same input hash + tool version), a step
 * whose outputs all still exist with the recorded hashes is skipped and its data reused ("resume
 * from the last verified step"); anything else is recomputed. Outputs are deterministic, so a
 * recomputed step writes the same bytes.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_LIMITS, type Limits, resolveLimits } from "@buildparty/protocol";
import { z } from "zod";
import { CancelledError, SimulatedCrash, WorkerError } from "./errors.js";
import { type Sha256, assertSafeRel, existsConfined, readConfined, sha256, writeAtomic } from "./fs.js";
import { CANCEL_NAME, IN_DIR, type JobInput, type JobOutputFile, OUT_DIR, type OutputKind, STATE_NAME } from "./job.js";
import type { ProgressEmitter } from "./progress.js";

export interface CancelSource {
  /** Reason when cancelled by a signal, else null. */
  reason(): string | null;
}

export interface StepRecord {
  outputs: JobOutputFile[];
  data: unknown;
  ms: number;
}

export const StateFile = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string(),
  inputSha256: z.string(),
  tool: z.string(),
  toolVersion: z.number(),
  workerVersion: z.string(),
  order: z.array(z.string()),
  steps: z.record(z.string(), z.object({ outputs: z.array(z.any()), data: z.unknown(), ms: z.number() })),
});
export type StateFile = z.infer<typeof StateFile>;

export interface WriteOptions {
  kind: OutputKind;
  mime?: string;
  dependsOn?: readonly string[];
}

export interface StepWriter {
  /** Write `out/<rel>` atomically and register it as an output of this step. */
  write(rel: string, data: Uint8Array | string, o: WriteOptions): Promise<JobOutputFile>;
}

export interface ToolContextOptions {
  jobDir: string;
  input: JobInput;
  inputSha256: Sha256;
  toolVersion: number;
  workerVersion: string;
  progress: ProgressEmitter;
  cancel: CancelSource;
  state: StateFile | null;
  startedAt: number;
  faultAfterStep?: string;
  log?: (msg: string) => void;
}

export class ToolContext {
  readonly jobDir: string;
  readonly input: JobInput;
  readonly seed: number;
  readonly limits: Limits;
  readonly progressEmitter: ProgressEmitter;
  readonly stepTimings: { key: string; ms: number; resumed: boolean }[] = [];
  readonly resumedSteps: string[] = [];
  private readonly files: JobOutputFile[] = [];
  private readonly paths = new Set<string>();
  private outputBytes = 0;
  private state: StateFile;
  private lastYield = performance.now();
  private readonly opts: ToolContextOptions;

  constructor(opts: ToolContextOptions) {
    this.opts = opts;
    this.jobDir = opts.jobDir;
    this.input = opts.input;
    this.seed = opts.input.seed;
    this.progressEmitter = opts.progress;
    try {
      this.limits = opts.input.limits.protocol ? resolveLimits(opts.input.limits.protocol) : DEFAULT_LIMITS;
    } catch (e) {
      throw new WorkerError("invalidInput", `limits.protocol is invalid: ${(e as Error).message.slice(0, 200)}`);
    }
    const fresh: StateFile = {
      schemaVersion: 1,
      jobId: opts.input.jobId,
      inputSha256: opts.inputSha256,
      tool: opts.input.tool,
      toolVersion: opts.toolVersion,
      workerVersion: opts.workerVersion,
      order: [],
      steps: {},
    };
    const s = opts.state;
    this.state =
      s && s.jobId === fresh.jobId && s.inputSha256 === fresh.inputSha256 && s.tool === fresh.tool && s.toolVersion === fresh.toolVersion ? s : fresh;
  }

  /** Every output registered so far, in step order. */
  get outputs(): readonly JobOutputFile[] {
    return this.files;
  }

  log(msg: string): void {
    this.opts.log?.(msg);
  }

  progress(label: string, done: number, total: number): void {
    this.progressEmitter.progress(label, done, total);
  }

  /** Throws when cancelled or over the wall-clock budget. Cheap; call between units of work. */
  checkpointSync(): void {
    const r = this.opts.cancel.reason();
    if (r) throw new CancelledError(r);
    if (existsSync(join(this.jobDir, CANCEL_NAME))) throw new CancelledError("cancel sentinel");
    const elapsed = Date.now() - this.opts.startedAt;
    if (elapsed > this.input.limits.maxWallMs) {
      throw new WorkerError("budgetTime", `job exceeded its wall-clock budget (${elapsed} ms > ${this.input.limits.maxWallMs} ms)`, {
        details: { elapsedMs: elapsed, limitMs: this.input.limits.maxWallMs },
        hint: "reduce the work (fewer items, smaller sizes) or raise limits.maxWallMs",
      });
    }
  }

  /** Like checkpointSync, but yields to the event loop every ~50 ms so signal handlers can run. */
  async checkpoint(): Promise<void> {
    const now = performance.now();
    if (now - this.lastYield > 50) {
      this.lastYield = now;
      await new Promise<void>((r) => setImmediate(r));
    }
    this.checkpointSync();
  }

  /** Read an input file (`in/...` or an earlier output `out/...`) with the input byte cap. */
  async readJobFile(rel: string, maxBytes = this.input.limits.maxInputBytes): Promise<Uint8Array> {
    assertSafeRel(rel);
    if (!rel.startsWith(`${IN_DIR}/`) && !rel.startsWith(`${OUT_DIR}/`)) throw new WorkerError("pathForbidden", `job files must be under in/ or out/: ${rel}`);
    return readConfined(this.jobDir, rel, Math.min(maxBytes, this.input.limits.maxInputBytes));
  }

  private register(f: JobOutputFile): void {
    const lower = f.path.toLowerCase();
    if (this.paths.has(lower)) throw new WorkerError("internal", `output ${f.path} registered twice`);
    if (this.files.length + 1 > this.input.limits.maxOutputFiles) {
      throw new WorkerError("budgetFiles", `job would write more than ${this.input.limits.maxOutputFiles} files`, { details: { limit: this.input.limits.maxOutputFiles } });
    }
    if (this.outputBytes + f.bytes > this.input.limits.maxOutputBytes) {
      throw new WorkerError("budgetOutputBytes", `outputs would exceed ${this.input.limits.maxOutputBytes} bytes`, {
        details: { bytes: this.outputBytes + f.bytes, limit: this.input.limits.maxOutputBytes },
        hint: "lower preview size, disable LODs or reduce counts",
      });
    }
    this.paths.add(lower);
    this.outputBytes += f.bytes;
    this.files.push(f);
  }

  /** Run (or resume) a step. `data` must be JSON-serialisable. */
  async step<T>(key: string, label: string, fn: (w: StepWriter) => Promise<T> | T): Promise<T> {
    await this.checkpoint();
    const prev = this.state.steps[key];
    if (prev && (await this.verifyOutputs(prev.outputs as JobOutputFile[]))) {
      for (const f of prev.outputs as JobOutputFile[]) this.register(f);
      this.resumedSteps.push(key);
      this.stepTimings.push({ key, ms: 0, resumed: true });
      this.progressEmitter.step(key, label, "resumed");
      return prev.data as T;
    }
    this.progressEmitter.step(key, label, "start");
    const t0 = performance.now();
    const outputs: JobOutputFile[] = [];
    const writer: StepWriter = {
      write: async (rel, data, o) => {
        await this.checkpoint();
        const path = `${OUT_DIR}/${rel}`;
        assertSafeRel(path, "output path");
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        if (bytes.byteLength === 0) throw new WorkerError("internal", `output ${path} is empty`);
        const f: JobOutputFile = {
          path,
          sha256: sha256(bytes),
          bytes: bytes.byteLength,
          kind: o.kind,
          ...(o.mime ? { mime: o.mime } : {}),
          dependsOn: [...new Set(o.dependsOn ?? [])].sort(),
        };
        this.register(f);
        await writeAtomic(this.jobDir, path, bytes);
        outputs.push(f);
        return f;
      },
    };
    const data = await fn(writer);
    const ms = Math.round(performance.now() - t0);
    // JSON round-trip: what is stored is exactly what a resumed run gets back.
    const stored = data === undefined ? null : (JSON.parse(JSON.stringify(data)) as unknown);
    this.state.steps[key] = { outputs, data: stored, ms };
    if (!this.state.order.includes(key)) this.state.order.push(key);
    await writeAtomic(this.jobDir, STATE_NAME, JSON.stringify(this.state));
    this.stepTimings.push({ key, ms, resumed: false });
    this.progressEmitter.step(key, label, "done");
    if (this.opts.faultAfterStep === key) throw new SimulatedCrash(key);
    return stored as T;
  }

  private async verifyOutputs(outputs: JobOutputFile[]): Promise<boolean> {
    for (const f of outputs) {
      if (!(await existsConfined(this.jobDir, f.path))) return false;
      try {
        const b = await readConfined(this.jobDir, f.path, f.bytes);
        if (b.byteLength !== f.bytes || sha256(b) !== f.sha256) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
}
