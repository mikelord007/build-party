/**
 * LOCAL "sandbox" — `provider: "local"`. THIS IS NOT AN ARCHIL SANDBOX AND NOT AN ISOLATION BOUNDARY.
 *
 * It runs ONLY allow-listed trusted tool runners: Node entry files whose absolute paths the server
 * supplies at construction (e.g. the project's worker). `exec(argv)` requires `argv[0]` to be the
 * runner's registered name; the child is `process.execPath <entry> ...argv[1..]` with
 * `shell: false`, a per-sandbox scratch directory as cwd, an env allow-list, a hard timeout, a hard
 * output cap and kill on cancel. Anything else is refused.
 *
 * Guest paths (`/work/jobs/<jobId>/...`) map into the scratch directory; upload/download are
 * confined to it (resolve + prefix + realpath checks, symlinks refused).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { ForbiddenError, InvalidError, LimitExceededError, NotFoundError, UnsupportedError } from "../core/errors.js";
import { createOperationLog, runOp, sanitizeId, withDeadline, type CallOptions, type OperationLog } from "../core/ops.js";
import { normalizeGuestPath } from "../core/paths.js";
import { assertNoSecrets, validateEnv } from "../core/shell.js";
import type {
  ExecOptions,
  ExecResult,
  SandboxCapabilities,
  SandboxCreateSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxStatus,
  TransferOptions,
} from "../core/types.js";
import { assertConfined, isWithin, mapFsError } from "./fs-util.js";

export interface LocalSandboxOptions {
  /** Scratch root; each sandbox gets `<scratchRoot>/<id>/`. */
  scratchRoot: string;
  /** name -> absolute path of a trusted Node entry file. The ONLY things that can run. */
  runners: Record<string, string>;
  /** Host env names copied into children (values from this process). Default: a minimal OS set. */
  envAllowList?: readonly string[];
  /** Node binary (default: this process's). */
  nodePath?: string;
  log?: OperationLog;
  /** Upper bound for any exec timeout (ms). Default 10 min. */
  maxExecTimeoutMs?: number;
  /** Live server secret values: an env map carrying one (under any name) is refused. */
  secretValues?: readonly string[];
}

const DEFAULT_ENV_ALLOW = ["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "TZ", "WINDIR", "COMSPEC", "PATHEXT"];

interface LocalSandboxState {
  info: SandboxInfo;
  runner: string;
  scratch: string;
  env: Record<string, string>;
  running: Set<import("node:child_process").ChildProcess>;
}

export class LocalSandboxProvider implements SandboxProvider {
  readonly provider = "local" as const;
  readonly log: OperationLog;
  readonly capabilities: SandboxCapabilities = {
    provider: "local",
    mounts: false,
    pause: false,
    stopStart: true,
    fork: false,
    reattach: true,
    arbitraryCommands: false,
    shellStringTransport: false,
  };
  private readonly sandboxes = new Map<string, LocalSandboxState>();
  private readonly scratchRoot: string;
  private readonly runners: Map<string, string>;

  constructor(private readonly opts: LocalSandboxOptions) {
    this.log = opts.log ?? createOperationLog();
    this.scratchRoot = resolve(opts.scratchRoot);
    this.runners = new Map();
    for (const [name, entry] of Object.entries(opts.runners)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new InvalidError(`runner name ${JSON.stringify(name)} is invalid`);
      if (!isAbsolute(entry)) throw new InvalidError(`runner ${name} entry must be an absolute path`);
      this.runners.set(name, resolve(entry));
    }
  }

  private run<T>(op: string, id: string, o: CallOptions | undefined, fn: () => Promise<T>, detail?: Record<string, string | number | boolean>): Promise<T> {
    return runOp(
      {
        op: `sandbox.${op}`,
        target: sanitizeId(id),
        provider: "local",
        log: this.log,
        idempotent: false,
        mapError: (e) => mapFsError(e, op),
        ...(o?.signal ? { signal: o.signal } : {}),
        ...(o?.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        ...(detail ? { detail } : {}),
      },
      () => fn(),
    );
  }

  private state(id: string): LocalSandboxState {
    const s = this.sandboxes.get(id);
    if (!s || s.info.status === "deleted") throw new NotFoundError(`local sandbox ${id} not found`, { provider: "local" });
    return s;
  }

  async create(spec: SandboxCreateSpec, o?: CallOptions): Promise<SandboxInfo> {
    const runner = spec.image ?? [...this.runners.keys()][0];
    if (!runner || !this.runners.has(runner)) throw new ForbiddenError(`local sandbox can only run allow-listed runners (${[...this.runners.keys()].join(", ") || "none configured"})`, { provider: "local" });
    if (spec.mounts && spec.mounts.length > 0) throw new UnsupportedError("local sandboxes do not support disk mounts; upload inputs instead", { provider: "local" });
    const env = validateEnv(spec.env);
    assertNoSecrets(env, this.opts.secretValues);
    const id = `local-sbx-${randomBytes(8).toString("hex")}`;
    return this.run("create", id, o, async () => {
      const scratch = join(this.scratchRoot, id);
      await fs.mkdir(join(scratch, "work"), { recursive: true });
      const now = Date.now();
      const info: SandboxInfo = {
        id,
        name: spec.name ?? id,
        provider: "local",
        status: "running",
        labels: { ...(spec.labels ?? {}) },
        mounts: [],
        createdAt: new Date(now).toISOString(),
        ...(spec.timeoutMs ? { expiresAt: new Date(now + spec.timeoutMs).toISOString() } : {}),
      };
      this.sandboxes.set(id, { info, runner, scratch, env, running: new Set() });
      return { ...info };
    });
  }

  async get(id: string): Promise<SandboxInfo> {
    return { ...this.state(id).info };
  }

  async status(id: string): Promise<SandboxStatus> {
    return this.sandboxes.get(id)?.info.status ?? "deleted";
  }

  remainingMs(info: SandboxInfo, now = Date.now()): number | undefined {
    return info.expiresAt ? Date.parse(info.expiresAt) - now : undefined;
  }

  /** Map a guest path into the scratch dir (string math + realpath confinement). */
  private async hostPath(s: LocalSandboxState, guestPath: string): Promise<string> {
    const g = normalizeGuestPath(guestPath);
    const p = resolve(s.scratch, ...g.split("/").filter(Boolean));
    if (!isWithin(s.scratch, p)) throw new ForbiddenError("guest path escapes the sandbox scratch directory");
    await assertConfined(s.scratch, p);
    return p;
  }

  async exec(id: string, argv: readonly string[], o: ExecOptions): Promise<ExecResult> {
    const s = this.state(id);
    if (s.info.status !== "running") throw new InvalidError(`sandbox ${id} is ${s.info.status}`);
    if (!Array.isArray(argv) || argv.length === 0) throw new InvalidError("argv must be a non-empty array");
    const name = argv[0]!;
    const entry = this.runners.get(name);
    if (!entry || name !== s.runner) throw new ForbiddenError(`local sandbox refuses ${JSON.stringify(name)}: only the allow-listed runner ${s.runner} may run`, { provider: "local" });
    for (const a of argv) if (typeof a !== "string" || a.includes("\0")) throw new InvalidError("argv items must be NUL-free strings");
    if (!(o.timeoutMs > 0) || !(o.maxOutputBytes > 0)) throw new InvalidError("timeoutMs and maxOutputBytes are required");
    const timeoutMs = Math.min(o.timeoutMs, this.opts.maxExecTimeoutMs ?? 600_000);
    const execEnv = validateEnv(o.env);
    assertNoSecrets(execEnv, this.opts.secretValues);
    const cwd = o.cwd ? await this.hostPath(s, o.cwd) : join(s.scratch, "work");
    await fs.mkdir(cwd, { recursive: true });

    const baseEnv: Record<string, string> = {};
    for (const k of this.opts.envAllowList ?? DEFAULT_ENV_ALLOW) {
      const v = process.env[k];
      if (v !== undefined) baseEnv[k] = v;
    }
    const env = { ...baseEnv, ...s.env, ...execEnv, BP_SANDBOX_SCRATCH: s.scratch, BP_SANDBOX_PROVIDER: "local" };

    return this.run(
      "exec",
      id,
      undefined,
      () =>
        new Promise<ExecResult>((resolvePromise) => {
          const t0 = performance.now();
          const child = spawn(this.opts.nodePath ?? process.execPath, [entry, ...argv.slice(1)], {
            cwd,
            env,
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          s.running.add(child);
          const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
          let total = 0;
          let truncated = false;
          let status: ExecResult["status"] | undefined;
          const kill = (why: ExecResult["status"]) => {
            if (status) return;
            status = why;
            child.kill("SIGKILL");
          };
          const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
            if (status === "output-limit") return;
            o.onOutput?.(stream, new Uint8Array(chunk));
            const room = o.maxOutputBytes - total;
            if (chunk.byteLength > room) {
              if (room > 0) out[stream].push(chunk.subarray(0, room));
              total = o.maxOutputBytes;
              truncated = true;
              kill("output-limit");
              return;
            }
            total += chunk.byteLength;
            out[stream].push(chunk);
          };
          child.stdout.on("data", onData("stdout"));
          child.stderr.on("data", onData("stderr"));
          const timer = setTimeout(() => kill("timeout"), timeoutMs);
          const onAbort = () => kill("cancelled");
          o.signal?.addEventListener("abort", onAbort, { once: true });
          if (o.signal?.aborted) onAbort();
          const finish = (code: number | null, err?: Error) => {
            clearTimeout(timer);
            o.signal?.removeEventListener("abort", onAbort);
            s.running.delete(child);
            const final: ExecResult["status"] = status ?? (err ? "failed" : "exited");
            resolvePromise({
              status: final,
              ...(final === "exited" && code !== null ? { exitCode: code } : {}),
              stdout: Buffer.concat(out.stdout).toString("utf8"),
              stderr: Buffer.concat(out.stderr).toString("utf8") + (err ? `\n${err.message}` : ""),
              truncated,
              ms: Math.round(performance.now() - t0),
            });
          };
          child.once("error", (err) => finish(null, err));
          child.once("close", (code) => finish(code));
        }),
      { runner: name },
    );
  }

  async upload(id: string, guestPath: string, data: Uint8Array, o: TransferOptions): Promise<void> {
    const s = this.state(id);
    if (data.byteLength > o.maxBytes) throw new LimitExceededError(`upload is ${data.byteLength} bytes (limit ${o.maxBytes})`, { provider: "local" });
    return this.run("upload", id, o, async () => {
      const p = await this.hostPath(s, guestPath);
      await fs.mkdir(resolve(p, ".."), { recursive: true });
      await assertConfined(s.scratch, p);
      await fs.writeFile(p, data, { mode: o.mode ?? 0o644 });
    }, { bytes: data.byteLength });
  }

  async download(id: string, guestPath: string, o: TransferOptions): Promise<Uint8Array> {
    const s = this.state(id);
    return this.run("download", id, o, async () => {
      const p = await this.hostPath(s, guestPath);
      const st = await fs.lstat(p);
      if (!st.isFile()) throw new ForbiddenError("only regular files can be downloaded");
      if (st.size > o.maxBytes) throw new LimitExceededError(`download is ${st.size} bytes (limit ${o.maxBytes})`, { provider: "local" });
      const bytes = new Uint8Array(await fs.readFile(p));
      if (bytes.byteLength > o.maxBytes) throw new LimitExceededError(`download exceeds ${o.maxBytes} bytes`, { provider: "local" });
      return bytes;
    });
  }

  private killAll(s: LocalSandboxState): void {
    for (const c of s.running) c.kill("SIGKILL");
  }

  async stop(id: string): Promise<SandboxInfo> {
    const s = this.state(id);
    this.killAll(s);
    s.info.status = "stopped";
    this.log.emit({ op: "sandbox.stop", target: sanitizeId(id), ms: 0, ok: true, provider: "local", attempts: 1, at: Date.now() });
    return { ...s.info };
  }

  async start(id: string): Promise<SandboxInfo> {
    const s = this.state(id);
    s.info.status = "running";
    this.log.emit({ op: "sandbox.start", target: sanitizeId(id), ms: 0, ok: true, provider: "local", attempts: 1, at: Date.now() });
    return { ...s.info };
  }

  async pause(_id: string): Promise<SandboxInfo> {
    throw new UnsupportedError("local sandboxes cannot pause", { provider: "local" });
  }
  async resume(_id: string): Promise<SandboxInfo> {
    throw new UnsupportedError("local sandboxes cannot resume", { provider: "local" });
  }
  async fork(_id: string): Promise<SandboxInfo> {
    throw new UnsupportedError("local sandboxes cannot fork", { provider: "local" });
  }

  async destroy(id: string, o?: CallOptions): Promise<void> {
    const s = this.sandboxes.get(id);
    if (!s) return;
    this.killAll(s);
    s.info.status = "deleted";
    await this.run("destroy", id, o, () => withDeadline(() => fs.rm(s.scratch, { recursive: true, force: true, maxRetries: 3 }), { timeoutMs: 30_000 }, "destroy"));
    this.sandboxes.delete(id);
  }

  /** Host directory backing a local sandbox (tests / local handoff). */
  scratchDir(id: string): string {
    return this.state(id).scratch;
  }
}
