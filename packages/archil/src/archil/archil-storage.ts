/**
 * Archil StorageProvider, built only from surfaces verified live (docs/probes/archil.md):
 *  - root files:       `disk` SDK object API (getObject/putObject/headObject/listObjects/deleteObject).
 *                      Committed on return; a PUT replaces the whole object (`atomicWrite: object-put`).
 *  - branch files:     raw S3 bucket `{diskId}.{branch}` (the SDK's Disk targets root only).
 *  - checkpoint reads: raw S3 `?versionId=<checkpoint>`.
 *  - create-only:      raw S3 `If-None-Match: *` (documented; covered by the live contract suite).
 *  - branches:         Disk.createBranch / listBranches / getBranch. 409 is ambiguous ("name exists"
 *                      vs "checkpoint not committed"): disambiguated with getBranch before retrying.
 *  - checkpoints:      ArchilCliCheckpointer (CLI inside a short-lived sandbox). Listing checkpoints is
 *                      CLI-only and would need the API key in the guest -> unsupported here.
 *  - directory markers (zero-byte keys ending in "/") are filtered from listings.
 * Credentials come from the server env only; the API key never enters a sandbox.
 */
import { randomUUID } from "node:crypto";
import { Archil, type Branch, type Disk } from "disk";
import { AlreadyExistsError, InvalidError, LimitExceededError, StorageError, UnsupportedError } from "../core/errors.js";
import { contentHash, hashHex, toBytes } from "../core/hash.js";
import { createOperationLog, runOp, target, type CallOptions, type OperationLog, type RetryPolicy } from "../core/ops.js";
import { assertName, normalizeKey, normalizePrefix } from "../core/paths.js";
import { quoteArgv } from "../core/shell.js";
import type {
  BranchInfo,
  CheckpointInfo,
  CreateBranchOptions,
  DiskRecord,
  DiskRef,
  FlushResult,
  ListResult,
  ObjectStat,
  StorageCapabilities,
  StorageProvider,
  VerifyResult,
  WriteOptions,
  WriteResult,
} from "../core/types.js";
import { ArchilCliCheckpointer, unsupportedCheckpoints, type ArchilCheckpointerOptions } from "./checkpointer.js";
import { archilErrorMapper } from "./errors.js";
import { ArchilRawS3 } from "./raw-s3.js";

export const ARCHIL_AWS_REGIONS = ["aws-us-east-1", "aws-us-west-2", "aws-eu-west-1"] as const;
const DISK_ID_RE = /^dsk-[0-9a-f]{16}$/;

export interface ArchilStorageOptions {
  apiKey: string;
  region: string;
  s3BaseUrl?: string;
  /** Seconds the SDK keeps retrying a create while a region has no capacity (SDK default 10). */
  maxThrottleWait?: number;
  log?: OperationLog;
  retry?: RetryPolicy;
  /** Default per-call timeout in ms (default 60 s; checkpoints 5 min). */
  timeoutMs?: number;
  /** `put` (default): one PUT, atomic + committed on return. `exec-rename`: `.tmp/` PUT + `mv` via serverless disk.exec (root only, ~1.7 s, billed per exec). */
  atomicMode?: "put" | "exec-rename";
  /**
   * Checkpoints via the in-sandbox CLI. `false` disables checkpoints. Default: enabled, with a warm
   * tool sandbox kept for `keepWarmMs` (default 120 s; 0 under test runners). Call `dispose()`.
   */
  checkpointer?: false | Partial<Omit<ArchilCheckpointerOptions, "client" | "region" | "log">>;
  /** Max retries while createBranch sees 409 "checkpoint not committed" (default 8). */
  branchNotCommittedRetries?: number;
}

/** Build options from the server environment (ARCHIL_API_KEY, ARCHIL_REGION, optional ARCHIL_S3_BASE_URL / ARCHIL_MAX_THROTTLE_WAIT). */
export function archilOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): Pick<ArchilStorageOptions, "apiKey" | "region" | "s3BaseUrl" | "maxThrottleWait"> {
  const apiKey = env.ARCHIL_API_KEY;
  const region = env.ARCHIL_REGION;
  if (!apiKey || !region) throw new InvalidError("ARCHIL_API_KEY and ARCHIL_REGION must be set in the server environment");
  return {
    apiKey,
    region,
    ...(env.ARCHIL_S3_BASE_URL ? { s3BaseUrl: env.ARCHIL_S3_BASE_URL } : {}),
    ...(env.ARCHIL_MAX_THROTTLE_WAIT ? { maxThrottleWait: Number(env.ARCHIL_MAX_THROTTLE_WAIT) } : {}),
  };
}

export class ArchilStorageProvider implements StorageProvider {
  readonly provider = "archil" as const;
  readonly log: OperationLog;
  readonly client: Archil;
  readonly capabilities: StorageCapabilities;
  readonly checkpointer: ArchilCliCheckpointer | undefined;
  private readonly raw: ArchilRawS3;
  private readonly disks = new Map<string, Disk>();
  private readonly mapError: (e: unknown) => StorageError;

  constructor(private readonly opts: ArchilStorageOptions) {
    if (!opts.apiKey) throw new InvalidError("apiKey is required");
    if (!(ARCHIL_AWS_REGIONS as readonly string[]).includes(opts.region)) {
      throw new InvalidError(`ARCHIL_REGION ${opts.region} is not an AWS region; sandboxes, checkpoints and branches need one of ${ARCHIL_AWS_REGIONS.join(", ")}`);
    }
    const [major, minor] = process.versions.node.split(".").map(Number);
    if ((major ?? 0) < 22 || ((major ?? 0) === 22 && (minor ?? 0) < 19)) {
      throw new UnsupportedError(`the Archil SDK needs Node >= 22.19 (running ${process.versions.node}); run through pnpm (useNodeVersion 22.24)`);
    }
    this.log = opts.log ?? createOperationLog();
    this.client = new Archil({
      apiKey: opts.apiKey,
      region: opts.region,
      ...(opts.s3BaseUrl ? { s3BaseUrl: opts.s3BaseUrl } : {}),
      ...(opts.maxThrottleWait !== undefined ? { maxThrottleWait: opts.maxThrottleWait } : {}),
    });
    this.raw = new ArchilRawS3({ apiKey: opts.apiKey, region: opts.region, ...(opts.s3BaseUrl ? { baseUrl: opts.s3BaseUrl } : {}) });
    this.mapError = archilErrorMapper([opts.apiKey]);
    this.checkpointer =
      opts.checkpointer === false
        ? undefined
        : new ArchilCliCheckpointer({ client: this.client, region: opts.region, log: this.log, secretValues: [opts.apiKey], ...(opts.checkpointer ?? {}) });
    this.capabilities = {
      provider: "archil",
      durability: "committed-on-return",
      atomicWrite: opts.atomicMode === "exec-rename" ? "exec-rename" : "object-put",
      conditionalCreate: true,
      checkpoints: Boolean(this.checkpointer),
      listCheckpoints: false,
      checkpointDelete: false,
      branchDelete: false,
      mergeBranch: false,
      branches: true,
      nestedBranches: true,
      readAtCheckpoint: true,
      mountBranch: false,
      diffCheckpoints: false,
      branchIsSecurityBoundary: false,
    };
  }

  /** Wait for queued checkpoints, then release the warm checkpoint sandbox, if any. */
  async dispose(): Promise<void> {
    await this.checkpointer?.dispose();
  }

  /** Start the warm checkpoint sandbox ahead of a burst of saves (no-op when keep-warm is off). */
  async prewarmCheckpoints(): Promise<void> {
    await this.checkpointer?.prewarm();
  }

  private run<T>(op: string, tgt: string, idempotent: boolean, o: CallOptions | undefined, fn: (signal: AbortSignal) => Promise<T>, detail?: Record<string, string | number | boolean>, defaultTimeout?: number): Promise<T> {
    const timeoutMs = o?.timeoutMs ?? defaultTimeout ?? this.opts.timeoutMs ?? 60_000;
    return runOp(
      {
        op: `storage.${op}`,
        target: tgt,
        provider: "archil",
        log: this.log,
        idempotent,
        mapError: this.mapError,
        timeoutMs,
        ...(this.opts.retry ? { retry: this.opts.retry } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
        ...(detail ? { detail } : {}),
      },
      fn,
    );
  }

  private async disk(diskId: string): Promise<Disk> {
    if (!DISK_ID_RE.test(diskId)) throw new InvalidError(`not an Archil disk id: ${JSON.stringify(diskId)}`);
    let d = this.disks.get(diskId);
    if (!d) {
      d = await this.client.disks.get(diskId);
      this.disks.set(diskId, d);
    }
    return d;
  }

  private bucket(ref: DiskRef): string {
    if (!DISK_ID_RE.test(ref.diskId)) throw new InvalidError(`not an Archil disk id: ${JSON.stringify(ref.diskId)}`);
    if (ref.branch !== undefined) assertName("branch", ref.branch);
    return ArchilRawS3.bucket(ref.diskId, ref.branch);
  }

  private record(d: Disk): DiskRecord {
    return { provider: "archil", diskId: d.id, name: d.name, region: d.region || this.opts.region, createdAt: new Date(d.createdAt).toISOString() };
  }

  // ------------------------------------------------------------ lifecycle
  async createDisk(name: string, o?: CallOptions): Promise<DiskRecord> {
    assertName("disk", name);
    return this.run("createDisk", name, false, o, async () => {
      // Archil returns 200 + the existing disk for a same-name/same-config create: refuse explicitly.
      const existing = await this.client.disks.list({ name });
      if (existing.some((d) => d.name === name && d.status !== "deleted" && d.status !== "deleting")) {
        throw new AlreadyExistsError(`an Archil disk named ${name} already exists`, { provider: "archil" });
      }
      const { disk, tokenIdentifier } = await this.client.disks.create({ name });
      this.disks.set(disk.id, disk);
      // Least privilege: revoke the auto-created one-time mount token right away.
      if (tokenIdentifier) await disk.removeTokenUser(tokenIdentifier);
      return this.record(disk);
    }, undefined, 120_000);
  }

  async getDisk(diskId: string, o?: CallOptions): Promise<DiskRecord> {
    return this.run("getDisk", target(diskId), true, o, async () => {
      if (!DISK_ID_RE.test(diskId)) throw new InvalidError(`not an Archil disk id: ${JSON.stringify(diskId)}`);
      const d = await this.client.disks.get(diskId);
      this.disks.set(diskId, d);
      return this.record(d);
    });
  }

  /** Deletes the disk with every branch and checkpoint (verified live). Idempotent. */
  async deleteDisk(diskId: string, o?: CallOptions): Promise<void> {
    return this.run("deleteDisk", target(diskId), true, o, async () => {
      try {
        await (await this.disk(diskId)).delete();
      } catch (e) {
        if (this.mapError(e).code !== "NotFound") throw e;
      }
      this.disks.delete(diskId);
    });
  }

  async listDisks(namePrefix = "", o?: CallOptions): Promise<DiskRecord[]> {
    return this.run("listDisks", namePrefix || "*", true, o, async () =>
      (await this.client.disks.list()).filter((d) => d.name.startsWith(namePrefix) && d.status !== "deleted").map((d) => this.record(d)),
    );
  }

  // ---------------------------------------------------------------- files
  async read(ref: DiskRef, key: string, o?: CallOptions & { maxBytes?: number }): Promise<Uint8Array> {
    const k = normalizeKey(key);
    return this.run("read", target(ref.diskId, ref.branch, k), true, o, async (signal) => {
      if (ref.branch) return this.raw.getObject(this.bucket(ref), k, { signal, ...(o?.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}) });
      const d = await this.disk(ref.diskId);
      if (o?.maxBytes !== undefined) {
        const head = await d.headObject(k);
        if (head && head.size > o.maxBytes) throw new LimitExceededError(`${k} is ${head.size} bytes (limit ${o.maxBytes})`, { provider: "archil" });
      }
      return d.getObject(k);
    });
  }

  async stat(ref: DiskRef, key: string, o?: CallOptions): Promise<ObjectStat | null> {
    const k = normalizeKey(key);
    return this.run("stat", target(ref.diskId, ref.branch, k), true, o, async (signal) => {
      if (ref.branch) {
        const m = await this.raw.headObject(this.bucket(ref), k, { signal });
        return m ? { key: k, size: m.size, ...(m.etag ? { etag: m.etag } : {}), ...(m.lastModified ? { modifiedAt: m.lastModified } : {}) } : null;
      }
      const m = await (await this.disk(ref.diskId)).headObject(k);
      return m ? { key: k, size: m.size, ...(m.etag ? { etag: m.etag } : {}), ...(m.lastModified ? { modifiedAt: m.lastModified.toISOString() } : {}) } : null;
    });
  }

  async exists(ref: DiskRef, key: string, o?: CallOptions): Promise<boolean> {
    return (await this.stat(ref, key, o)) !== null;
  }

  async write(ref: DiskRef, key: string, data: Uint8Array | string, o?: WriteOptions): Promise<WriteResult> {
    const k = normalizeKey(key);
    const bytes = toBytes(data);
    // A plain PUT is idempotent (same bytes -> same object); a create-only PUT is not.
    return this.run(
      "write",
      target(ref.diskId, ref.branch, k),
      !o?.ifAbsent,
      o,
      async (signal) => {
        let etag: string | undefined;
        if (ref.branch || o?.ifAbsent) {
          etag = (await this.raw.putObject(this.bucket(ref), k, bytes, { signal, ...(o?.contentType ? { contentType: o.contentType } : {}), ...(o?.ifAbsent ? { ifNoneMatchStar: true } : {}) })).etag;
        } else {
          etag = (await (await this.disk(ref.diskId)).putObject(k, bytes, { contentType: o?.contentType ?? "application/octet-stream" })).etag;
        }
        return { key: k, size: bytes.byteLength, durability: "committed-on-return" as const, ...(etag ? { etag } : {}) };
      },
      { bytes: bytes.byteLength },
    );
  }

  /**
   * `object-put` (default): a single PUT replaces the whole object atomically and is committed when
   * the call returns — that IS the atomic write on Archil. `exec-rename`: `.tmp/` PUT + `mv -f` in a
   * serverless `disk.exec` (root only; for callers that need POSIX rename semantics).
   */
  async writeAtomic(ref: DiskRef, key: string, data: Uint8Array | string, o?: WriteOptions): Promise<WriteResult> {
    if (this.opts.atomicMode !== "exec-rename" || ref.branch || o?.ifAbsent) return this.write(ref, key, data, o);
    const k = normalizeKey(key);
    const bytes = toBytes(data);
    const tmp = `.tmp/${Date.now().toString(36)}-${randomUUID()}`;
    return this.run(
      "writeAtomic",
      target(ref.diskId, ref.branch, k),
      true,
      o,
      async () => {
        const d = await this.disk(ref.diskId);
        await d.putObject(tmp, bytes);
        const dir = k.includes("/") ? k.slice(0, k.lastIndexOf("/")) : ".";
        // Fixed script; the three paths are positional parameters, never parsed as shell code.
        const cmd = quoteArgv(["sh", "-c", 'cd /mnt/archil && mkdir -p -- "$1" && mv -f -- "$2" "$3" && (rmdir .tmp 2>/dev/null || true) && sync', "bp-rename", dir, tmp, k]);
        const res = await d.exec(cmd);
        if (res.exitCode !== 0) {
          await d.deleteObject(tmp).catch(() => undefined);
          throw new StorageError("Internal", `atomic rename failed (exit ${res.exitCode})`, { provider: "archil" });
        }
        return { key: k, size: bytes.byteLength, durability: "committed-on-return" as const };
      },
      { bytes: bytes.byteLength, mode: "exec-rename" },
      300_000,
    );
  }

  async list(ref: DiskRef, prefix = "", o?: CallOptions & { recursive?: boolean }): Promise<ListResult> {
    const pre = normalizePrefix(prefix);
    return this.run("list", target(ref.diskId, ref.branch, pre || "/"), true, o, async (signal) => {
      // Live: POSIX-created directories appear as zero-byte keys ending in "/": filtered out.
      if (ref.branch) {
        const r = await this.raw.listObjects(this.bucket(ref), pre, o?.recursive ?? false, { signal });
        return { objects: r.objects.filter((x) => !x.key.endsWith("/")).map((x) => ({ key: x.key, size: x.size, ...(x.etag ? { etag: x.etag } : {}) })), prefixes: r.prefixes };
      }
      const r = await (await this.disk(ref.diskId)).listObjects(pre, { recursive: o?.recursive ?? false });
      return {
        objects: r.objects
          .filter((x) => !x.key.endsWith("/"))
          .map((x) => ({ key: x.key, size: x.size, ...(x.etag ? { etag: x.etag } : {}), ...(x.lastModified ? { modifiedAt: x.lastModified.toISOString() } : {}) })),
        prefixes: r.commonPrefixes,
      };
    });
  }

  async delete(ref: DiskRef, key: string, o?: CallOptions): Promise<void> {
    const k = normalizeKey(key);
    return this.run("delete", target(ref.diskId, ref.branch, k), true, o, async (signal) => {
      if (ref.branch) return this.raw.deleteObject(this.bucket(ref), k, { signal });
      return (await this.disk(ref.diskId)).deleteObject(k);
    });
  }

  /** Object-API writes are committed on return; nothing to flush (a mounted writer flushes in its guest). */
  async flush(ref: DiskRef, o?: CallOptions): Promise<FlushResult> {
    return this.run("flush", target(ref.diskId, ref.branch), true, o, async () => ({ kind: "noop-already-committed" as const }));
  }

  async verify(ref: DiskRef, key: string, sha256: string, o?: CallOptions): Promise<VerifyResult> {
    const want = hashHex(sha256);
    try {
      const bytes = await this.read(ref, key, o);
      const actual = contentHash(bytes);
      return { ok: actual === `sha256:${want}`, actual, size: bytes.byteLength, missing: false };
    } catch (e) {
      if (e instanceof StorageError && e.code === "NotFound") return { ok: false, missing: true };
      throw e;
    }
  }

  // -------------------------------------------------------------- history
  async createCheckpoint(ref: DiskRef, name: string, o?: CallOptions): Promise<CheckpointInfo> {
    assertName("checkpoint", name);
    if (!this.checkpointer) throw unsupportedCheckpoints();
    const cp = this.checkpointer;
    return this.run(
      "createCheckpoint",
      target(ref.diskId, ref.branch, name),
      false,
      o,
      async (signal) => {
        const d = await this.disk(ref.diskId);
        const timings = await cp.create(d, name, ref.branch, signal);
        return { name, ref: { ...ref }, createdAt: new Date().toISOString(), timings };
      },
      undefined,
      300_000,
    );
  }

  async listCheckpoints(): Promise<CheckpointInfo[]> {
    throw new UnsupportedError(
      "listing checkpoints is CLI-only (`archil checkpoints list`) and needs the API key in the guest, which Build Party never allows; use the WorldDisk save records",
      { provider: "archil" },
    );
  }

  async readAtCheckpoint(ref: DiskRef, checkpoint: string, key: string, o?: CallOptions): Promise<Uint8Array> {
    assertName("checkpoint", checkpoint);
    const k = normalizeKey(key);
    return this.run("readAtCheckpoint", target(ref.diskId, ref.branch, `${checkpoint}:${k}`), true, o, (signal) =>
      this.raw.getObject(this.bucket(ref), k, { versionId: checkpoint, signal }),
    );
  }

  private branchInfo(diskId: string, b: Branch, all?: Branch[]): BranchInfo {
    let fromBranch: string | undefined;
    if (b.from_checkpoint_filesystem_id !== diskId) {
      fromBranch = all?.find((x) => x.filesystem_id === b.from_checkpoint_filesystem_id)?.branch_name;
    }
    return {
      ref: { diskId, branch: b.branch_name },
      fromCheckpoint: b.from_checkpoint_name,
      ...(fromBranch ? { fromBranch } : {}),
      createdAt: new Date(b.created_at).toISOString(),
      filesystemId: b.filesystem_id,
    };
  }

  async createBranch(diskId: string, name: string, o: CreateBranchOptions): Promise<BranchInfo> {
    assertName("branch", name);
    assertName("checkpoint", o.fromCheckpoint);
    if (o.fromBranch !== undefined) assertName("branch", o.fromBranch);
    const idempotencyKey = randomUUID();
    const maxRetries = this.opts.branchNotCommittedRetries ?? 8;
    return this.run(
      "createBranch",
      target(diskId, name),
      false,
      o,
      async (signal) => {
        const d = await this.disk(diskId);
        for (let attempt = 0; ; attempt++) {
          try {
            const b = await d.createBranch({ name, fromCheckpoint: o.fromCheckpoint, ...(o.fromBranch ? { fromBranch: o.fromBranch } : {}), idempotencyKey });
            return { ...this.branchInfo(diskId, b), ...(o.fromBranch ? { fromBranch: o.fromBranch } : {}) };
          } catch (e) {
            const err = this.mapError(e);
            if (err.code !== "Conflict") throw err;
            // 409 = "name exists" OR "checkpoint not yet committed". Disambiguate before retrying
            // (live: retrying a duplicate name blindly burned ~55 s).
            const exists = await d.getBranch(name).then(
              () => true,
              () => false,
            );
            if (exists) throw new AlreadyExistsError(`branch ${name} already exists on this disk`, { provider: "archil", status: 409, cause: e });
            if (attempt >= maxRetries || signal.aborted) throw new StorageError("Conflict", `createBranch kept returning 409 (checkpoint ${o.fromCheckpoint} not committed?)`, { provider: "archil", status: 409, ambiguous: true, cause: e });
            await new Promise((r) => setTimeout(r, Math.min(5000, 500 * (attempt + 1))));
          }
        }
      },
      undefined,
      120_000,
    );
  }

  async listBranches(diskId: string, o?: CallOptions): Promise<BranchInfo[]> {
    return this.run("listBranches", target(diskId), true, o, async () => {
      const all = await (await this.disk(diskId)).listBranches();
      return all.map((b) => this.branchInfo(diskId, b, all)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }
}
