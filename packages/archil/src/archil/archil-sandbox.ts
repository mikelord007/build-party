/**
 * Archil SandboxProvider over `disk` 1.20.0 (verified surfaces: docs/probes/archil.md §3).
 *
 *  - exec takes an argv array; the SDK transport takes one command string, so argv goes through the
 *    single audited `quoteArgv` (core/shell.ts). Output is streamed with `sandbox.run().output`, capped
 *    (the SDK has no cap) and the process is killed on cap, timeout or abort.
 *  - `connection_closed` before any output is a transient transport error (seen live once): retried
 *    once only when the caller marks the command idempotent.
 *  - The API key never enters a sandbox: env maps are checked by name and by value.
 *  - fork: only from an unmounted template (live: 409 `sandbox_fork_mounted` even for readOnly mounts);
 *    after a fork we wait for the source to leave `pending` (live: a refused fork left it pending).
 */
import { randomBytes } from "node:crypto";
import { Archil, type Sandbox, type SandboxMountSpec } from "disk";
import { ForbiddenError, InvalidError, LimitExceededError, NotFoundError, StorageError, TimeoutError, UnsupportedError } from "../core/errors.js";
import { createOperationLog, runOp, sanitizeId, type CallOptions, type OperationLog, type RetryPolicy } from "../core/ops.js";
import { normalizeGuestPath } from "../core/paths.js";
import { assertNoSecrets, quoteArgv, validateEnv } from "../core/shell.js";
import type {
  ExecOptions,
  ExecResult,
  SandboxCapabilities,
  SandboxCreateSpec,
  SandboxInfo,
  SandboxMount,
  SandboxProvider,
  SandboxStatus,
  TransferOptions,
} from "../core/types.js";
import { archilErrorMapper } from "./errors.js";

export const DEFAULT_SANDBOX_IMAGE = "node:24-bookworm";
const DISK_ID_RE = /^dsk-[0-9a-f]{16}$/;
const SANDBOX_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface ArchilSandboxOptions {
  /** Existing client (shared with the storage provider), or apiKey + region. */
  client?: Archil;
  apiKey?: string;
  region?: string;
  log?: OperationLog;
  retry?: RetryPolicy;
  /** Control-plane call timeout (ms). Default 120 s (create/start wait for `running`). */
  timeoutMs?: number;
  /** Secret values that must never appear in a sandbox env (the API key is always included). */
  secretValues?: string[];
}

function toInfo(s: Sandbox): SandboxInfo {
  const started = s.runningAt ?? s.createdAt;
  const live = s.status === "running" || s.status === "pending";
  return {
    id: s.id,
    name: s.name,
    provider: "archil",
    status: s.status as SandboxStatus,
    labels: { ...(s.labels ?? {}) },
    mounts: (s.mounts ?? []).map((m) => ({ diskId: m.diskId, path: m.path, readOnly: m.readOnly, conditional: m.conditional })),
    createdAt: s.createdAt.toISOString(),
    ...(live && s.maxTtlSeconds ? { expiresAt: new Date(started.getTime() + s.maxTtlSeconds * 1000).toISOString() } : {}),
  };
}

/**
 * The SDK downloads with `cat -- "$path"` in the guest and wraps ANY failure in a
 * `SandboxFileTransferError` (HTTP-like status 500 -> would map to Transient and be retried).
 * A failure whose message carries `cat`'s own diagnostic for the path is not transient:
 * missing -> NotFound, directory -> Invalid, permission -> Forbidden. Transport failures
 * (connection_closed, output gaps, network) keep their transient mapping.
 */
export function classifyDownloadError(e: unknown, path: string, mapError: (e: unknown) => StorageError): StorageError {
  if (e instanceof StorageError) return e;
  const err = e as { code?: unknown; cause?: unknown; message?: unknown };
  const isTransfer = err?.code === "SANDBOX_FILE_TRANSFER_FAILED" || (e as Error)?.name === "SandboxFileTransferError";
  const causeMsg = String((err?.cause as Error | undefined)?.message ?? err?.message ?? "");
  if (isTransfer && /^cat: /m.test(causeMsg) && !TRANSPORT_RE.test(causeMsg)) {
    if (/No such file or directory|Not a directory/i.test(causeMsg)) return new NotFoundError(`sandbox file not found: ${path}`, { provider: "archil", cause: e });
    if (/Is a directory/i.test(causeMsg)) return new InvalidError(`sandbox path is a directory: ${path}`, { provider: "archil", cause: e });
    if (/Permission denied/i.test(causeMsg)) return new ForbiddenError(`sandbox file is not readable: ${path}`, { provider: "archil", cause: e });
  }
  return mapError(e);
}

const TRANSPORT_RE = /connection_closed|output gap|ECONNRESET|socket hang up|fetch failed|network/i;

export class ArchilSandboxProvider implements SandboxProvider {
  readonly provider = "archil" as const;
  readonly log: OperationLog;
  readonly client: Archil;
  readonly capabilities: SandboxCapabilities = {
    provider: "archil",
    mounts: true,
    pause: true,
    stopStart: true,
    fork: true,
    reattach: true,
    arbitraryCommands: true,
    shellStringTransport: true,
  };
  readonly #secrets: string[];
  private readonly mapError: (e: unknown) => StorageError;

  constructor(private readonly opts: ArchilSandboxOptions) {
    if (opts.client) this.client = opts.client;
    else {
      if (!opts.apiKey || !opts.region) throw new InvalidError("ArchilSandboxProvider needs a client or apiKey + region");
      this.client = new Archil({ apiKey: opts.apiKey, region: opts.region });
    }
    this.log = opts.log ?? createOperationLog();
    this.#secrets = [...(opts.secretValues ?? []), ...(opts.apiKey ? [opts.apiKey] : [])];
    this.mapError = archilErrorMapper(this.#secrets);
  }

  private run<T>(op: string, id: string, idempotent: boolean, o: CallOptions | undefined, fn: (signal: AbortSignal) => Promise<T>, detail?: Record<string, string | number | boolean>, timeoutDefault = true): Promise<T> {
    const timeoutMs = o?.timeoutMs ?? (timeoutDefault ? (this.opts.timeoutMs ?? 120_000) : undefined);
    return runOp(
      {
        op: `sandbox.${op}`,
        target: sanitizeId(id),
        provider: "archil",
        log: this.log,
        idempotent,
        mapError: this.mapError,
        ...(this.opts.retry ? { retry: this.opts.retry } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(detail ? { detail } : {}),
      },
      fn,
    );
  }

  /**
   * One SDK `Sandbox` object per id. Each object owns its process connection; re-fetching it for
   * every call re-opened that connection and cost ~1-1.5 s per exec (measured live), so objects are
   * cached and `fresh` re-reads state in place with `refresh()`.
   */
  private readonly objects = new Map<string, Sandbox>();

  private async sb(id: string, fresh = false): Promise<Sandbox> {
    const cached = this.objects.get(id);
    if (cached) {
      if (!fresh) return cached;
      try {
        return await cached.refresh();
      } catch (e) {
        this.objects.delete(id);
        throw e;
      }
    }
    const s = await this.client.sandboxes.get(id);
    this.objects.set(id, s);
    return s;
  }

  async create(spec: SandboxCreateSpec, o?: CallOptions): Promise<SandboxInfo> {
    const name = spec.name ?? `bp-sbx-${randomBytes(6).toString("hex")}`;
    if (!SANDBOX_NAME_RE.test(name)) throw new InvalidError(`sandbox name must be 1-63 of [a-z0-9-]: ${JSON.stringify(name)}`);
    const env = validateEnv(spec.env);
    assertNoSecrets(env, this.#secrets);
    const seenDisks = new Set<string>();
    const mounts: SandboxMountSpec[] | undefined = spec.mounts?.map((m: SandboxMount) => {
      if (!DISK_ID_RE.test(m.diskId)) throw new InvalidError(`mount diskId must be a root disk id dsk-<16 hex> (branches cannot be mounted): ${JSON.stringify(m.diskId)}`);
      if (seenDisks.has(m.diskId)) throw new InvalidError(`disk ${m.diskId} is mounted twice (Archil allows one mount per disk per sandbox)`);
      seenDisks.add(m.diskId);
      return { disk: m.diskId, path: normalizeGuestPath(m.path), ...(m.readOnly ? { readOnly: true } : {}), ...(m.conditional ? { conditional: true } : {}) };
    });
    const ttl = spec.timeoutMs !== undefined ? Math.min(86_400, Math.max(60, Math.ceil(spec.timeoutMs / 1000))) : undefined;
    const idle = spec.idleTimeoutMs !== undefined ? Math.min(86_400, Math.max(0, Math.ceil(spec.idleTimeoutMs / 1000))) : undefined;
    return this.run(
      "create",
      name,
      false,
      o,
      async () => {
        const created = await this.client.sandboxes.create({
            name,
            baseImage: spec.image ?? DEFAULT_SANDBOX_IMAGE,
            ...(spec.vcpu ? { vcpuCount: spec.vcpu } : {}),
            ...(spec.memoryMiB ? { memSizeMiB: spec.memoryMiB } : {}),
            ...(Object.keys(env).length ? { env } : {}),
            ...(mounts?.length ? { mounts } : {}),
            ...(ttl !== undefined ? { maxTtlSeconds: ttl } : {}),
            ...(idle !== undefined ? { idleTtlSeconds: idle } : {}),
            onTimeout: spec.onTimeout ?? "delete",
            labels: { "buildparty": "1", ...(spec.labels ?? {}) },
        });
        this.objects.set(created.id, created);
        return toInfo(created);
      },
      { mounts: mounts?.length ?? 0 },
    );
  }

  async get(id: string, o?: CallOptions): Promise<SandboxInfo> {
    return this.run("get", id, true, o, async () => toInfo(await this.sb(id, true)));
  }

  async status(id: string, o?: CallOptions): Promise<SandboxStatus> {
    try {
      return (await this.get(id, o)).status;
    } catch (e) {
      if (e instanceof StorageError && e.code === "NotFound") return "deleted";
      throw e;
    }
  }

  remainingMs(info: SandboxInfo, now = Date.now()): number | undefined {
    return info.expiresAt ? Date.parse(info.expiresAt) - now : undefined;
  }

  async exec(id: string, argv: readonly string[], o: ExecOptions): Promise<ExecResult> {
    const command = quoteArgv(argv);
    if (!(o.timeoutMs > 0) || !(o.maxOutputBytes > 0)) throw new InvalidError("timeoutMs and maxOutputBytes are required");
    const env = validateEnv(o.env);
    assertNoSecrets(env, this.#secrets, ["ARCHIL_MOUNT_TOKEN"]);
    const cwd = o.cwd ? normalizeGuestPath(o.cwd) : undefined;
    const first = this.objects.get(id) ?? (await this.run("get", id, true, { ...(o.signal ? { signal: o.signal } : {}) }, () => this.sb(id)));
    const attempt = (sb: Sandbox) => this.execOnce(sb, command, o, env, cwd);
    return this.run(
      "exec",
      id,
      false,
      { ...(o.signal ? { signal: o.signal } : {}) },
      async () => {
        try {
          return await attempt(first);
        } catch (e) {
          // Live: one `connection_closed` before exit, right after `archil unmount`. Only an idempotent
          // command may be re-run (on a fresh connection); others surface as Transient.
          if (!/connection_closed/i.test(String((e as Error)?.message))) throw e;
          this.objects.delete(id);
          if (!o.idempotent) throw e;
          return attempt(await this.sb(id));
        }
      },
      { argc: argv.length, ...(o.label ? { label: o.label } : {}) },
      false,
    );
  }

  private async execOnce(sb: Sandbox, command: string, o: ExecOptions, env: Record<string, string>, cwd: string | undefined): Promise<ExecResult> {
    const t0 = performance.now();
    const proc = await sb.run(command, {
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      // Runtime-side timeout (status `timed_out`) as a backstop to our own timer.
      timeoutSeconds: Math.ceil(o.timeoutMs / 1000) + 5,
      collectOutput: false,
    });
    const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const text = { stdout: "", stderr: "" };
    let total = 0;
    let stopReason: "output-limit" | "timeout" | "cancelled" | undefined;
    let signalStopped: () => void = () => undefined;
    const stopped = new Promise<"stopped">((resolve) => {
      signalStopped = () => resolve("stopped");
    });
    const killer = (why: "timeout" | "cancelled") => {
      if (stopReason) return;
      stopReason = why;
      signalStopped();
      void proc.kill().catch(() => undefined);
    };
    const timer = setTimeout(() => killer("timeout"), o.timeoutMs);
    const onAbort = () => killer("cancelled");
    o.signal?.addEventListener("abort", onAbort, { once: true });
    if (o.signal?.aborted) onAbort();
    try {
      const iterator = proc.output[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), stopped]);
        if (next === "stopped" || next.done) break;
        const chunk = next.value;
        o.onOutput?.(chunk.stream, chunk.data);
        const room = o.maxOutputBytes - total;
        const part = chunk.data.byteLength > room ? chunk.data.subarray(0, Math.max(0, room)) : chunk.data;
        total += part.byteLength;
        text[chunk.stream] += dec[chunk.stream].decode(part, { stream: true });
        if (part.byteLength < chunk.data.byteLength) {
          stopReason = "output-limit";
          await proc.kill().catch(() => undefined);
          break;
        }
      }
      if (stopReason) {
        await proc.disconnect().catch(() => undefined);
        return { status: stopReason, stdout: text.stdout, stderr: text.stderr, truncated: stopReason === "output-limit", ms: Math.round(performance.now() - t0) };
      }
      const r = await proc.wait();
      const status: ExecResult["status"] =
        r.status === "timed_out" ? "timeout" : r.status === "cancelled" ? "cancelled" : r.exitCode !== undefined ? "exited" : "failed";
      return {
        status,
        ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
        stdout: text.stdout,
        stderr: text.stderr,
        truncated: false,
        ms: Math.round(performance.now() - t0),
      };
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
    }
  }

  async upload(id: string, guestPath: string, data: Uint8Array, o: TransferOptions): Promise<void> {
    const path = normalizeGuestPath(guestPath);
    if (data.byteLength > o.maxBytes) throw new LimitExceededError(`upload is ${data.byteLength} bytes (limit ${o.maxBytes})`, { provider: "archil" });
    await this.run(
      "upload",
      id,
      true,
      o,
      async () => {
        const sb = await this.sb(id);
        await sb.files.uploadFile(data, path, o.mode !== undefined ? { mode: o.mode } : undefined);
      },
      { bytes: data.byteLength },
    );
  }

  async download(id: string, guestPath: string, o: TransferOptions): Promise<Uint8Array> {
    const path = normalizeGuestPath(guestPath);
    return this.run("download", id, true, o, async () => {
      const sb = await this.sb(id);
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        await sb.files.downloadFile(path, (chunk) => {
          total += chunk.byteLength;
          if (total > o.maxBytes) throw new LimitExceededError(`download exceeds ${o.maxBytes} bytes`, { provider: "archil" });
          chunks.push(chunk);
        });
      } catch (e) {
        if (total > o.maxBytes) throw new LimitExceededError(`download exceeds ${o.maxBytes} bytes`, { provider: "archil", cause: e });
        throw classifyDownloadError(e, path, this.mapError);
      }
      return new Uint8Array(Buffer.concat(chunks));
    });
  }

  async stop(id: string, o?: CallOptions): Promise<SandboxInfo> {
    return this.run("stop", id, true, o, async () => toInfo(await (await this.sb(id)).stop()));
  }
  async start(id: string, o?: CallOptions): Promise<SandboxInfo> {
    return this.run("start", id, true, o, async () => toInfo(await (await this.sb(id)).start()));
  }
  /** Types/docs only (not exercised live). Connecting to a paused sandbox returns 409: resume first. */
  async pause(id: string, o?: CallOptions): Promise<SandboxInfo> {
    return this.run("pause", id, false, o, async () => toInfo(await (await this.sb(id)).pause()));
  }
  async resume(id: string, o?: CallOptions): Promise<SandboxInfo> {
    return this.run("resume", id, true, o, async () => toInfo(await (await this.sb(id)).resume()));
  }

  private async waitWhilePending(id: string, maxMs: number, signal?: AbortSignal): Promise<Sandbox> {
    const deadline = Date.now() + maxMs;
    for (;;) {
      const s = await this.sb(id, true);
      if (s.status !== "pending" && s.status !== "pausing" && s.status !== "stopping") return s;
      if (Date.now() > deadline) throw new TimeoutError(`sandbox ${sanitizeId(id)} stayed ${s.status} for ${maxMs} ms`, { provider: "archil" });
      if (signal?.aborted) throw new StorageError("Aborted", "aborted", { provider: "archil" });
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async fork(id: string, o?: CallOptions & { name?: string; labels?: Record<string, string> }): Promise<SandboxInfo> {
    if (o?.name !== undefined && !SANDBOX_NAME_RE.test(o.name)) throw new InvalidError("fork name must be 1-63 of [a-z0-9-]");
    return this.run("fork", id, false, o, async (signal) => {
      const src = await this.waitWhilePending(id, 60_000, signal);
      if (src.mounts.length > 0) {
        throw new UnsupportedError("fork only from an unmounted template sandbox (Archil refuses sandboxes with mounts: sandbox_fork_mounted; mounted disks would be shared, not branched)", { provider: "archil" });
      }
      try {
        const child = await src.fork({ ...(o?.name ? { name: o.name } : {}), ...(o?.labels ? { labels: o.labels } : {}) });
        this.objects.set(child.id, child);
        return toInfo(child);
      } finally {
        await this.waitWhilePending(id, 60_000).catch(() => undefined);
      }
    });
  }

  async destroy(id: string, o?: CallOptions): Promise<void> {
    await this.run("destroy", id, true, o, async () => {
      let sb: Sandbox;
      try {
        sb = await this.sb(id, true);
      } catch (e) {
        this.objects.delete(id);
        if (this.mapError(e).code === "NotFound") return;
        throw e;
      }
      this.objects.delete(id);
      if (sb.status === "deleted" || sb.status === "deleting") return;
      if (sb.status === "paused") await sb.resume().catch(() => undefined);
      if (!["stopped", "exited", "failed"].includes(sb.status)) await sb.stop();
      try {
        await sb.delete();
      } catch (e) {
        if (this.mapError(e).code !== "NotFound") throw e;
      }
    });
  }

  /** Sandboxes carrying all of `labels` (cleanup / verification). */
  async listByLabels(labels: Record<string, string>, o?: CallOptions): Promise<SandboxInfo[]> {
    return this.run("list", "labels", true, o, async () => (await this.client.sandboxes.list({ labels })).map(toInfo));
  }

  async listByNamePrefix(namePrefix: string, o?: CallOptions): Promise<SandboxInfo[]> {
    return this.run("list", namePrefix, true, o, async () => (await this.client.sandboxes.list({ namePrefix })).map(toInfo));
  }
}
