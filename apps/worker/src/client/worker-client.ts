/**
 * WorkerClient: run one worker tool in a sandbox (Archil or local) or a local job root.
 *
 * Uploads `job-input.json` (+ `in/` files), runs the runner with an argv list (never a shell
 * string), streams and bounds the JSON Lines progress, enforces a timeout, cancels by writing the
 * `cancel` sentinel and then killing, and reads back `job-output.json`. The returned `manifest` is
 * ready for `importJobOutputs(source, manifest, disk)` from @buildparty/archil.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JobOutputSource, SandboxProvider } from "@buildparty/archil";
import { TOOL_CONTRACTS, type ToolArgs, type ToolName, type ToolResult } from "../contracts.js";
import { CANCEL_NAME, type ImportManifest, JOB_INPUT_NAME, JOB_OUTPUT_NAME, type JobInputInit, type ProgressLine, SAFE_REL_PATH_RE, type WorkerJobOutput, WorkerJobOutput as WorkerJobOutputSchema, type WorkerLimitsInput, type WorldRef, toImportManifest } from "../runtime/job.js";

export const DEFAULT_GUEST_ENTRY = "/work/bin/worker.bundle.mjs";
export const DEFAULT_RUNNER_NAME = "worker";
export const JOBS_ROOT_GUEST = "/work/jobs";

export interface RunToolOptions<T extends ToolName> {
  /** Sandbox mode: provider + sandbox id (Archil or local). */
  sandboxProvider?: SandboxProvider;
  sandboxId?: string;
  /** Local mode: jobs are created under `<localJobRoot>/<jobId>` and the bundle runs as a child process. */
  localJobRoot?: string;
  /** Local mode: runner file (default: the built bundle next to this package). */
  bundlePath?: string;
  jobId: string;
  tool: T;
  args: ToolArgs<T>;
  seed: number;
  limits?: WorkerLimitsInput;
  worldRef?: WorldRef;
  /** Extra input files, by path under `in/` (e.g. `{ "in/model.glb": bytes }`). */
  inputs?: Record<string, Uint8Array>;
  onProgress?: (line: ProgressLine) => void;
  signal?: AbortSignal;
  /** Hard timeout (default 10 min). The cancel sentinel is written `cancelGraceMs` before it. */
  timeoutMs?: number;
  /** Time between writing the cancel sentinel and killing the process (default 5 s). */
  cancelGraceMs?: number;
  /** Archil: node binary + guest runner path. Local sandbox: the runner name. */
  runner?: { node?: string; guestEntry?: string; name?: string };
  /** Extra environment for the runner (non-secret; e.g. test fault injection). */
  env?: Record<string, string>;
  /** Skip uploading job-input.json (resume a job whose input is already in place). */
  reuseInput?: boolean;
}

export interface RunToolResult<T extends ToolName> {
  jobId: string;
  exitCode: number | null;
  /** How the process ended from the client's view. */
  outcome: "exited" | "timeout" | "cancelled" | "output-limit" | "failed";
  /** Parsed job-output.json (null when the runner died before writing it). */
  output: WorkerJobOutput | null;
  result: ToolResult<T> | null;
  error: WorkerJobOutput["error"] | null;
  /** Archil-compatible manifest for `importJobOutputs` (null without output or on failure). */
  manifest: ImportManifest | null;
  /** Where the outputs are, for `importJobOutputs`. */
  source: JobOutputSource;
  progressLines: number;
  stderrTail: string;
  ms: number;
}

const MAX_PROGRESS_CALLBACKS = 2000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function lineParser(onLine: (l: ProgressLine) => void): { push(chunk: Uint8Array): void; count(): number } {
  let buf = "";
  let n = 0;
  const dec = new TextDecoder();
  return {
    push(chunk) {
      buf += dec.decode(chunk, { stream: true });
      if (buf.length > 64 * 1024) buf = buf.slice(-64 * 1024);
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line || line.length > 4096) continue;
        try {
          const v = JSON.parse(line) as ProgressLine;
          if (v && typeof v === "object" && (v.t === "progress" || v.t === "step" || v.t === "result") && n < MAX_PROGRESS_CALLBACKS) {
            n++;
            onLine(v);
          }
        } catch {
          /* not a progress line */
        }
      }
    },
    count: () => n,
  };
}

function checkRel(p: string): void {
  if (!SAFE_REL_PATH_RE.test(p) || !p.startsWith("in/")) throw new Error(`input path must be a safe relative path under in/: ${p}`);
}

function parseOutput(bytes: Uint8Array | null): WorkerJobOutput | null {
  if (!bytes) return null;
  try {
    const r = WorkerJobOutputSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

function defaultBundlePath(): string {
  // dist/client/worker-client.js or src/client/worker-client.ts -> <pkg>/dist/worker.bundle.mjs
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "dist", "worker.bundle.mjs");
}

export class WorkerClient {
  constructor(private readonly defaults: Partial<Pick<RunToolOptions<ToolName>, "sandboxProvider" | "sandboxId" | "localJobRoot" | "bundlePath" | "timeoutMs" | "cancelGraceMs" | "runner">> = {}) {}

  runTool<T extends ToolName>(o: RunToolOptions<T>): Promise<RunToolResult<T>> {
    return runTool({ ...this.defaults, ...o } as RunToolOptions<T>);
  }
}

/** Run one tool invocation. See {@link RunToolOptions}. */
export async function runTool<T extends ToolName>(o: RunToolOptions<T>): Promise<RunToolResult<T>> {
  const t0 = performance.now();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(o.jobId)) throw new Error("jobId must match the protocol Id pattern");
  // Own properties only: "constructor" / "__proto__" / "toString" are not tools.
  const contract = Object.hasOwn(TOOL_CONTRACTS, o.tool) ? TOOL_CONTRACTS[o.tool] : undefined;
  if (!contract) throw new Error(`unknown tool ${String(o.tool).slice(0, 40)}`);
  for (const p of Object.keys(o.inputs ?? {})) checkRel(p);
  const input: JobInputInit = {
    schemaVersion: 1,
    jobId: o.jobId,
    tool: o.tool,
    toolVersion: contract.version,
    args: o.args,
    seed: o.seed >>> 0,
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.worldRef ? { worldRef: o.worldRef } : {}),
  };
  const inputBytes = new TextEncoder().encode(`${JSON.stringify(input)}\n`);
  const timeoutMs = o.timeoutMs ?? 600_000;
  const grace = Math.min(o.cancelGraceMs ?? 5_000, Math.max(1, timeoutMs / 4));
  const parser = lineParser((l) => o.onProgress?.(l));
  let stderr = "";
  const onOutput = (stream: "stdout" | "stderr", data: Uint8Array) => {
    if (stream === "stdout") parser.push(data);
    else stderr = (stderr + new TextDecoder().decode(data)).slice(-4000);
  };

  if (o.sandboxProvider && o.sandboxId) {
    const p = o.sandboxProvider;
    const id = o.sandboxId;
    const guestJob = `${JOBS_ROOT_GUEST}/${o.jobId}`;
    if (!o.reuseInput) {
      await p.upload(id, `${guestJob}/${JOB_INPUT_NAME}`, inputBytes, { maxBytes: 4 * 1024 * 1024, ...(o.signal ? { signal: o.signal } : {}) });
      for (const [rel, data] of Object.entries(o.inputs ?? {})) await p.upload(id, `${guestJob}/${rel}`, data, { maxBytes: 256 * 1024 * 1024 });
    }
    const argv = p.capabilities.arbitraryCommands
      ? [o.runner?.node ?? "node", o.runner?.guestEntry ?? DEFAULT_GUEST_ENTRY, "run", "--job", guestJob]
      : [o.runner?.name ?? DEFAULT_RUNNER_NAME, "run", "--job", `jobs/${o.jobId}`];
    const kill = new AbortController();
    let cancelled = false;
    const sendCancel = async () => {
      if (cancelled) return;
      cancelled = true;
      try {
        await p.upload(id, `${guestJob}/${CANCEL_NAME}`, new TextEncoder().encode("cancel\n"), { maxBytes: 64, timeoutMs: Math.max(1000, grace) });
      } catch {
        /* best effort */
      }
      setTimeout(() => kill.abort(), grace).unref?.();
    };
    const onAbort = () => void sendCancel();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const softTimer = setTimeout(() => void sendCancel(), Math.max(1, timeoutMs - grace));
    let res;
    try {
      res = await p.exec(id, argv, { cwd: "/work", timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES, onOutput, signal: kill.signal, label: `worker.${o.tool}`, ...(o.env ? { env: o.env } : {}) });
    } finally {
      clearTimeout(softTimer);
      o.signal?.removeEventListener("abort", onAbort);
    }
    if (o.signal?.aborted && !cancelled) await sendCancel();
    let outBytes: Uint8Array | null = null;
    try {
      outBytes = await p.download(id, `${guestJob}/${JOB_OUTPUT_NAME}`, { maxBytes: 4 * 1024 * 1024 });
    } catch {
      outBytes = null;
    }
    const output = parseOutput(outBytes);
    const outcome = res.status === "cancelled" || (cancelled && output?.status === "cancelled") ? (o.signal?.aborted ? "cancelled" : res.status === "cancelled" ? "cancelled" : "timeout") : res.status;
    return finish(o, output, res.exitCode ?? null, outcome as RunToolResult<T>["outcome"], { kind: "sandbox", provider: p, sandboxId: id, root: JOBS_ROOT_GUEST }, parser.count(), (res.stderr || stderr).slice(-4000), t0);
  }

  if (!o.localJobRoot) throw new Error("give sandboxProvider + sandboxId, or localJobRoot");
  const root = resolve(o.localJobRoot);
  const jobDir = join(root, o.jobId);
  await mkdir(jobDir, { recursive: true });
  if (!o.reuseInput) {
    await writeFile(join(jobDir, JOB_INPUT_NAME), inputBytes);
    for (const [rel, data] of Object.entries(o.inputs ?? {})) {
      const p = join(jobDir, ...rel.split("/"));
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, data);
    }
  }
  const entry = o.bundlePath ?? defaultBundlePath();
  if (!isAbsolute(entry)) throw new Error("bundlePath must be absolute");
  const child = spawn(process.execPath, [entry, "run", "--job", jobDir], {
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env["PATH"] ?? "", ...(process.env["SYSTEMROOT"] ? { SYSTEMROOT: process.env["SYSTEMROOT"] } : {}), ...(o.env ?? {}) },
  });
  let outcome: RunToolResult<T>["outcome"] = "exited";
  let total = 0;
  const onData = (s: "stdout" | "stderr") => (b: Buffer) => {
    total += b.byteLength;
    if (total > MAX_OUTPUT_BYTES) {
      outcome = "output-limit";
      child.kill("SIGKILL");
      return;
    }
    onOutput(s, new Uint8Array(b));
  };
  child.stdout.on("data", onData("stdout"));
  child.stderr.on("data", onData("stderr"));
  let cancelled = false;
  const cancel = async (why: "cancelled" | "timeout") => {
    if (cancelled) return;
    cancelled = true;
    outcome = why;
    await writeFile(join(jobDir, CANCEL_NAME), "cancel\n").catch(() => {});
    setTimeout(() => child.kill("SIGKILL"), grace).unref();
  };
  const onAbort = () => void cancel("cancelled");
  o.signal?.addEventListener("abort", onAbort, { once: true });
  if (o.signal?.aborted) onAbort();
  const soft = setTimeout(() => void cancel("timeout"), Math.max(1, timeoutMs - grace));
  const code = await new Promise<number | null>((res) => {
    child.once("error", () => res(null));
    child.once("close", (c) => res(c));
  });
  clearTimeout(soft);
  o.signal?.removeEventListener("abort", onAbort);
  const output = parseOutput(await readFile(join(jobDir, JOB_OUTPUT_NAME)).then((b) => new Uint8Array(b), () => null));
  return finish(o, output, code, code === null && outcome === "exited" ? "failed" : outcome, { kind: "dir", jobDir }, parser.count(), stderr, t0);
}

function finish<T extends ToolName>(o: RunToolOptions<T>, output: WorkerJobOutput | null, exitCode: number | null, outcome: RunToolResult<T>["outcome"], source: JobOutputSource, progressLines: number, stderrTail: string, t0: number): RunToolResult<T> {
  let result: ToolResult<T> | null = null;
  if (output?.status === "ok" && output.result !== undefined) {
    const r = TOOL_CONTRACTS[o.tool].result.safeParse(output.result);
    result = r.success ? (r.data as ToolResult<T>) : null;
  }
  return {
    jobId: o.jobId,
    exitCode,
    outcome,
    output,
    result,
    error: output?.error ?? null,
    manifest: output?.status === "ok" ? toImportManifest(output) : null,
    source,
    progressLines,
    stderrTail,
    ms: Math.round(performance.now() - t0),
  };
}
