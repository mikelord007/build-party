/**
 * LOCAL StorageProvider — `provider: "local"`. THIS IS NOT ARCHIL. It implements the same contract
 * on a plain directory tree so the app and tests run without credentials, and it is never
 * presented as Archil.
 *
 * Layout under `root` (e.g. `<repo>/.data/disks`):
 *   <diskId>/disk.json                          DiskRecord (provider "local")
 *   <diskId>/<branch>/files/<key>               live files; root branch dir is "@root"
 *   <diskId>/<branch>/tmp/                      temp files for atomic writes
 *   <diskId>/<branch>/checkpoints/<name>/       { checkpoint.json, files/ } immutable snapshot
 *   <diskId>/<branch>/lineage.json              branches only
 *
 * Guarantees: every write is temp file + fsync + rename (+ directory fsync where the OS allows it),
 * so `durability === "fsync"`. Keys are validated, resolved, prefix-checked and realpath-checked
 * (symlink escapes are refused).
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { AlreadyExistsError, InvalidError, LimitExceededError, NotFoundError } from "../core/errors.js";
import { contentHash, hashHex, toBytes } from "../core/hash.js";
import { createOperationLog, runOp, target, type CallOptions, type OperationLog, type RetryPolicy } from "../core/ops.js";
import { assertName, normalizeKey, normalizePrefix } from "../core/paths.js";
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
import { assertConfined, atomicWrite, keyPath, mapFsError, pathExists, snapshotTree, walkFiles } from "./fs-util.js";

const ROOT_BRANCH_DIR = "@root";
const DISK_ID_RE = /^local-[0-9a-f]{16}$/;

export interface LocalStorageOptions {
  /** Isolated root directory, e.g. `<repo>/.data/disks`. Created if missing. */
  root: string;
  log?: OperationLog;
  retry?: RetryPolicy;
  /** Default per-call timeout (ms). */
  timeoutMs?: number;
}

interface CheckpointMeta {
  name: string;
  createdAt: string;
  mode: string;
  files: Record<string, string>;
}

interface LineageMeta {
  fromCheckpoint: string;
  fromBranch?: string;
  createdAt: string;
}

export class LocalStorageProvider implements StorageProvider {
  readonly provider = "local" as const;
  readonly log: OperationLog;
  readonly root: string;
  readonly capabilities: StorageCapabilities = {
    provider: "local",
    durability: "fsync",
    atomicWrite: "temp-rename",
    conditionalCreate: true,
    checkpoints: true,
    listCheckpoints: true,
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

  constructor(private readonly opts: LocalStorageOptions) {
    this.root = resolve(opts.root);
    this.log = opts.log ?? createOperationLog();
  }

  private run<T>(op: string, tgt: string, idempotent: boolean, o: CallOptions | undefined, fn: () => Promise<T>, detail?: Record<string, number | string | boolean>): Promise<T> {
    return runOp(
      {
        op: `storage.${op}`,
        target: tgt,
        provider: "local",
        log: this.log,
        idempotent,
        mapError: (e) => mapFsError(e, op),
        ...(this.opts.retry ? { retry: this.opts.retry } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
        ...((o?.timeoutMs ?? this.opts.timeoutMs) !== undefined ? { timeoutMs: o?.timeoutMs ?? this.opts.timeoutMs } : {}),
        ...(detail ? { detail } : {}),
      },
      () => fn(),
    );
  }

  // ---------------------------------------------------------------- paths
  private diskDir(diskId: string): string {
    if (!DISK_ID_RE.test(diskId)) throw new InvalidError(`not a local disk id: ${JSON.stringify(diskId)}`);
    return join(this.root, diskId);
  }
  private branchDir(ref: DiskRef): string {
    if (ref.branch !== undefined) assertName("branch", ref.branch);
    return join(this.diskDir(ref.diskId), ref.branch ?? ROOT_BRANCH_DIR);
  }
  private filesDir(ref: DiskRef): string {
    return join(this.branchDir(ref), "files");
  }
  private async assertBranch(ref: DiskRef): Promise<string> {
    const files = this.filesDir(ref);
    if (!(await pathExists(files))) throw new NotFoundError(`disk ${ref.diskId}${ref.branch ? `@${ref.branch}` : ""} not found`, { provider: "local" });
    return files;
  }
  /** Validated, confined absolute path for a key. */
  private async fileFor(ref: DiskRef, key: string): Promise<{ files: string; path: string }> {
    const files = await this.assertBranch(ref);
    const path = keyPath(files, key);
    await assertConfined(files, path);
    return { files, path };
  }

  // ------------------------------------------------------------ lifecycle
  async createDisk(name: string, o?: CallOptions): Promise<DiskRecord> {
    assertName("disk", name);
    return this.run("createDisk", name, false, o, async () => {
      await fs.mkdir(this.root, { recursive: true });
      for (const existing of await this.listDisksRaw()) {
        if (existing.name === name) throw new AlreadyExistsError(`a local disk named ${name} already exists`, { provider: "local" });
      }
      const diskId = `local-${randomBytes(8).toString("hex")}`;
      const dir = this.diskDir(diskId);
      await fs.mkdir(join(dir, ROOT_BRANCH_DIR, "files"), { recursive: true });
      await fs.mkdir(join(dir, ROOT_BRANCH_DIR, "tmp"), { recursive: true });
      const rec: DiskRecord = { provider: "local", diskId, name, region: "local", createdAt: new Date().toISOString() };
      await atomicWrite(join(dir, ROOT_BRANCH_DIR, "tmp"), join(dir, "disk.json"), toBytes(JSON.stringify(rec, null, 2)));
      return rec;
    });
  }

  async getDisk(diskId: string, o?: CallOptions): Promise<DiskRecord> {
    return this.run("getDisk", target(diskId), true, o, async () => {
      const p = join(this.diskDir(diskId), "disk.json");
      return JSON.parse(await fs.readFile(p, "utf8")) as DiskRecord;
    });
  }

  async deleteDisk(diskId: string, o?: CallOptions): Promise<void> {
    return this.run("deleteDisk", target(diskId), true, o, async () => {
      await fs.rm(this.diskDir(diskId), { recursive: true, force: true });
    });
  }

  private async listDisksRaw(): Promise<DiskRecord[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.root);
    } catch {
      return [];
    }
    const out: DiskRecord[] = [];
    for (const n of names) {
      if (!DISK_ID_RE.test(n)) continue;
      try {
        out.push(JSON.parse(await fs.readFile(join(this.root, n, "disk.json"), "utf8")) as DiskRecord);
      } catch {
        /* half-created disk: ignored */
      }
    }
    return out;
  }

  async listDisks(namePrefix = "", o?: CallOptions): Promise<DiskRecord[]> {
    return this.run("listDisks", namePrefix || "*", true, o, async () => (await this.listDisksRaw()).filter((d) => d.name.startsWith(namePrefix)));
  }

  // ---------------------------------------------------------------- files
  async read(ref: DiskRef, key: string, o?: CallOptions & { maxBytes?: number }): Promise<Uint8Array> {
    return this.run("read", target(ref.diskId, ref.branch, key), true, o, async () => {
      const { path } = await this.fileFor(ref, key);
      if (o?.maxBytes !== undefined) {
        const st = await fs.stat(path);
        if (st.size > o.maxBytes) throw new LimitExceededError(`${key} is ${st.size} bytes (limit ${o.maxBytes})`, { provider: "local" });
      }
      return new Uint8Array(await fs.readFile(path));
    });
  }

  async stat(ref: DiskRef, key: string, o?: CallOptions): Promise<ObjectStat | null> {
    return this.run("stat", target(ref.diskId, ref.branch, key), true, o, async () => {
      const { path } = await this.fileFor(ref, key);
      try {
        const st = await fs.stat(path);
        if (!st.isFile()) return null;
        return { key: normalizeKey(key), size: st.size, modifiedAt: st.mtime.toISOString() };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
        throw e;
      }
    });
  }

  async exists(ref: DiskRef, key: string, o?: CallOptions): Promise<boolean> {
    return (await this.stat(ref, key, o)) !== null;
  }

  /** Every local write is already temp + fsync + rename. */
  async write(ref: DiskRef, key: string, data: Uint8Array | string, o?: WriteOptions): Promise<WriteResult> {
    return this.doWrite("write", ref, key, data, o);
  }

  async writeAtomic(ref: DiskRef, key: string, data: Uint8Array | string, o?: WriteOptions): Promise<WriteResult> {
    return this.doWrite("writeAtomic", ref, key, data, o);
  }

  private doWrite(op: string, ref: DiskRef, key: string, data: Uint8Array | string, o?: WriteOptions): Promise<WriteResult> {
    const bytes = toBytes(data);
    // Retrying a plain replace is idempotent; a create-only write is not (a retry would see its own file).
    return this.run(op, target(ref.diskId, ref.branch, key), !o?.ifAbsent, o, async () => {
      const { path } = await this.fileFor(ref, key);
      await atomicWrite(join(this.branchDir(ref), "tmp"), path, bytes, o?.ifAbsent ?? false);
      // Re-check confinement after mkdir (a racing symlink swap would be caught here).
      await assertConfined(this.filesDir(ref), path);
      return { key: normalizeKey(key), size: bytes.byteLength, durability: "fsync" as const };
    }, { bytes: bytes.byteLength });
  }

  async list(ref: DiskRef, prefix = "", o?: CallOptions & { recursive?: boolean }): Promise<ListResult> {
    const pre = normalizePrefix(prefix);
    return this.run("list", target(ref.diskId, ref.branch, pre || "/"), true, o, async () => {
      const files = await this.assertBranch(ref);
      const all = (await walkFiles(files)).filter((k) => k.startsWith(pre)).sort();
      const objects: ObjectStat[] = [];
      const prefixes = new Set<string>();
      for (const k of all) {
        const rest = k.slice(pre.length);
        const slash = rest.indexOf("/");
        if (!o?.recursive && slash >= 0) {
          prefixes.add(pre + rest.slice(0, slash + 1));
          continue;
        }
        const st = await fs.stat(join(files, ...k.split("/")));
        objects.push({ key: k, size: st.size, modifiedAt: st.mtime.toISOString() });
      }
      return { objects, prefixes: [...prefixes].sort() };
    });
  }

  async delete(ref: DiskRef, key: string, o?: CallOptions): Promise<void> {
    return this.run("delete", target(ref.diskId, ref.branch, key), true, o, async () => {
      const { path } = await this.fileFor(ref, key);
      await fs.rm(path, { force: true });
    });
  }

  async flush(ref: DiskRef, o?: CallOptions): Promise<FlushResult> {
    return this.run("flush", target(ref.diskId, ref.branch), true, o, async () => {
      await this.assertBranch(ref);
      return { kind: "noop-already-committed" as const };
    });
  }

  async verify(ref: DiskRef, key: string, sha256: string, o?: CallOptions): Promise<VerifyResult> {
    const want = hashHex(sha256);
    return this.run("verify", target(ref.diskId, ref.branch, key), true, o, async () => {
      const { path } = await this.fileFor(ref, key);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await fs.readFile(path));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true };
        throw e;
      }
      const actual = contentHash(bytes);
      return { ok: actual === `sha256:${want}`, actual, size: bytes.byteLength, missing: false };
    });
  }

  // -------------------------------------------------------------- history
  private ckptDir(ref: DiskRef, name: string): string {
    return join(this.branchDir(ref), "checkpoints", assertName("checkpoint", name));
  }

  async createCheckpoint(ref: DiskRef, name: string, o?: CallOptions): Promise<CheckpointInfo> {
    assertName("checkpoint", name);
    const t0 = performance.now();
    return this.run("createCheckpoint", target(ref.diskId, ref.branch, name), false, o, async () => {
      const files = await this.assertBranch(ref);
      const dir = this.ckptDir(ref, name);
      if (await pathExists(dir)) throw new AlreadyExistsError(`checkpoint ${name} already exists on this branch`, { provider: "local" });
      const staging = `${dir}.staging-${randomBytes(4).toString("hex")}`;
      try {
        const snap = await snapshotTree(files, join(staging, "files"));
        const hashes: Record<string, string> = {};
        for (const k of snap.files) hashes[k] = contentHash(new Uint8Array(await fs.readFile(join(staging, "files", ...k.split("/")))));
        const createdAt = new Date().toISOString();
        const meta: CheckpointMeta = { name, createdAt, mode: snap.mode, files: hashes };
        await fs.writeFile(join(staging, "checkpoint.json"), JSON.stringify(meta, null, 2));
        await fs.rename(staging, dir); // the checkpoint appears atomically
        const ms = Math.round(performance.now() - t0);
        return { name, ref: { ...ref }, createdAt, timings: { totalMs: ms, steps: [{ step: `snapshot(${snap.mode})`, ms, ok: true }] } };
      } catch (e) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw e;
      }
    });
  }

  async listCheckpoints(ref: DiskRef, o?: CallOptions): Promise<CheckpointInfo[]> {
    return this.run("listCheckpoints", target(ref.diskId, ref.branch), true, o, async () => {
      await this.assertBranch(ref);
      const dir = join(this.branchDir(ref), "checkpoints");
      let names: string[] = [];
      try {
        names = await fs.readdir(dir);
      } catch {
        return [];
      }
      const out: CheckpointInfo[] = [];
      for (const n of names) {
        if (n.includes(".staging-")) continue;
        const meta = JSON.parse(await fs.readFile(join(dir, n, "checkpoint.json"), "utf8")) as CheckpointMeta;
        out.push({ name: meta.name, ref: { ...ref }, createdAt: meta.createdAt });
      }
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }

  async readAtCheckpoint(ref: DiskRef, checkpoint: string, key: string, o?: CallOptions): Promise<Uint8Array> {
    return this.run("readAtCheckpoint", target(ref.diskId, ref.branch, `${checkpoint}:${key}`), true, o, async () => {
      const dir = this.ckptDir(ref, checkpoint);
      if (!(await pathExists(dir))) throw new NotFoundError(`checkpoint ${checkpoint} not found`, { provider: "local" });
      const root = join(dir, "files");
      const p = keyPath(root, key);
      await assertConfined(root, p);
      return new Uint8Array(await fs.readFile(p));
    });
  }

  async createBranch(diskId: string, name: string, o: CreateBranchOptions): Promise<BranchInfo> {
    assertName("branch", name);
    if (name === ROOT_BRANCH_DIR) throw new InvalidError("reserved branch name");
    const source: DiskRef = o.fromBranch ? { diskId, branch: o.fromBranch } : { diskId };
    return this.run("createBranch", target(diskId, name), false, o, async () => {
      const src = this.ckptDir(source, o.fromCheckpoint);
      if (!(await pathExists(src))) throw new NotFoundError(`checkpoint ${o.fromCheckpoint} not found on ${o.fromBranch ?? "root"}`, { provider: "local" });
      const ref = { diskId, branch: name };
      const dst = this.branchDir(ref);
      if (await pathExists(dst)) throw new AlreadyExistsError(`branch ${name} already exists on this disk`, { provider: "local" });
      const staging = `${dst}.staging-${randomBytes(4).toString("hex")}`;
      try {
        await snapshotTree(join(src, "files"), join(staging, "files"));
        await fs.mkdir(join(staging, "tmp"), { recursive: true });
        const createdAt = new Date().toISOString();
        const lineage: LineageMeta = { fromCheckpoint: o.fromCheckpoint, ...(o.fromBranch ? { fromBranch: o.fromBranch } : {}), createdAt };
        await fs.writeFile(join(staging, "lineage.json"), JSON.stringify(lineage, null, 2));
        await fs.rename(staging, dst);
        return { ref, fromCheckpoint: o.fromCheckpoint, ...(o.fromBranch ? { fromBranch: o.fromBranch } : {}), createdAt };
      } catch (e) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw e;
      }
    });
  }

  async listBranches(diskId: string, o?: CallOptions): Promise<BranchInfo[]> {
    return this.run("listBranches", target(diskId), true, o, async () => {
      const out: BranchInfo[] = [];
      for (const n of await fs.readdir(this.diskDir(diskId))) {
        if (n === ROOT_BRANCH_DIR || n === "disk.json" || n.includes(".staging-")) continue;
        const lin = JSON.parse(await fs.readFile(join(this.diskDir(diskId), n, "lineage.json"), "utf8")) as LineageMeta;
        out.push({ ref: { diskId, branch: n }, fromCheckpoint: lin.fromCheckpoint, ...(lin.fromBranch ? { fromBranch: lin.fromBranch } : {}), createdAt: lin.createdAt });
      }
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }
}
