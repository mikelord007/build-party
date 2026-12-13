/**
 * Archil-backed StorageProvider, built only from verified surfaces:
 *
 *  - root disk files:   `disk` SDK object API (Disk.getObject/putObject/headObject/
 *                        listObjects/deleteObject) — S3-compatible, no FUSE, works on Windows.
 *  - branch files:      S3 API bucket `{diskId}.{branch}` (docs: protocols/s3-api) via lib/archil-s3.ts,
 *                        because the SDK's Disk object always targets the root bucket.
 *  - checkpoint reads:  S3 GetObject `versionId={checkpoint}` (docs: protocols/s3-api).
 *  - branches:          Disk.createBranch / listBranches (SDK, REST POST/GET /api/disks/{id}/branches).
 *  - checkpoints:       NO SDK/REST create. Delegated to a `Checkpointer` (the reference one runs
 *                        `archil checkpoints create` inside a sandbox — lib/archil-cli.ts).
 *
 * Not exercised against the live service yet (no key on the dev box) — see docs/probes/archil.md.
 */
import { createHash } from "node:crypto";
import { Archil, type Disk } from "disk";
import { ArchilRawS3 } from "../lib/archil-s3.ts";
import { normalizeKey } from "./local-storage.ts";
import type {
  BranchInfo,
  CheckpointRef,
  FlushResult,
  ListResult,
  ObjectStat,
  StorageCapabilities,
  StorageProvider,
  WorldRef,
} from "./types.ts";

export class ArchilUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchilUnsupportedError";
  }
}

/** Creates a checkpoint on a world (root or branch). Must not return before the checkpoint exists. */
export type Checkpointer = (disk: Disk, name: string, branch: string | undefined) => Promise<void>;

export interface ArchilStorageOptions {
  apiKey: string;
  /** Must be an AWS region for checkpoints/branches and for sandboxes/exec. */
  region: string;
  /**
   * "put": one S3 PutObject (object-level atomic replace).
   * "exec-rename": PutObject to `.tmp/…` then `mv -f` through disk.exec (POSIX rename on the disk;
   *  docs: "For atomic renames: mount the disk as a file system or use disk.exec"). Root disk only.
   */
  atomicMode?: "put" | "exec-rename";
  checkpointer?: Checkpointer;
  /** Remove the auto-generated mount token createDisk returns (least privilege). Default true. */
  revokeCreateToken?: boolean;
  /** Optional: label prefix for names. */
  namePrefix?: string;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const toBytes = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : d);
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class ArchilStorageProvider implements StorageProvider {
  readonly client: Archil;
  readonly raw: ArchilRawS3;
  readonly capabilities: StorageCapabilities;
  private readonly disks = new Map<string, Disk>();

  constructor(private readonly opts: ArchilStorageOptions) {
    this.client = new Archil({ apiKey: opts.apiKey, region: opts.region });
    this.raw = new ArchilRawS3({ apiKey: opts.apiKey, region: opts.region });
    this.capabilities = {
      provider: "archil",
      atomicReplace: true,
      tempRename: opts.atomicMode === "exec-rename",
      checkpoints: Boolean(opts.checkpointer),
      branches: true,
      nestedBranches: true,
      readAtCheckpoint: true,
      deleteCheckpointOrBranch: false,
      mergeBranch: false,
    };
  }

  private async disk(diskId: string): Promise<Disk> {
    let d = this.disks.get(diskId);
    if (!d) {
      d = await this.client.disks.get(diskId);
      this.disks.set(diskId, d);
    }
    return d;
  }

  // ------------------------------------------------------------ lifecycle
  async createWorld(name: string): Promise<WorldRef> {
    const { disk, tokenIdentifier } = await this.client.disks.create({ name: `${this.opts.namePrefix ?? ""}${name}` });
    this.disks.set(disk.id, disk);
    if ((this.opts.revokeCreateToken ?? true) && tokenIdentifier) await disk.removeTokenUser(tokenIdentifier);
    return { diskId: disk.id, name: disk.name };
  }

  async getWorld(diskId: string): Promise<WorldRef> {
    const d = await this.disk(diskId);
    return { diskId: d.id, name: d.name };
  }

  async deleteWorld(ref: WorldRef): Promise<void> {
    if (ref.branch) throw new ArchilUnsupportedError("Archil cannot delete an individual branch");
    await (await this.disk(ref.diskId)).delete();
    this.disks.delete(ref.diskId);
  }

  // ---------------------------------------------------------------- files
  private bucket(ref: WorldRef): string {
    return ArchilRawS3.bucket(ref.diskId, ref.branch);
  }

  async read(ref: WorldRef, key: string): Promise<Uint8Array> {
    const k = normalizeKey(key);
    if (!ref.branch) return (await this.disk(ref.diskId)).getObject(k);
    return this.raw.getObject(this.bucket(ref), k);
  }

  async stat(ref: WorldRef, key: string): Promise<ObjectStat | null> {
    const k = normalizeKey(key);
    if (!ref.branch) {
      const m = await (await this.disk(ref.diskId)).headObject(k);
      return m ? { key: k, size: m.size, etag: m.etag, modifiedAt: m.lastModified } : null;
    }
    const m = await this.raw.headObject(this.bucket(ref), k);
    return m ? { key: k, size: m.size, etag: m.etag } : null;
  }

  async write(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat> {
    const k = normalizeKey(key);
    const bytes = toBytes(data);
    if (!ref.branch) {
      const r = await (await this.disk(ref.diskId)).putObject(k, bytes, { contentType: "application/octet-stream" });
      return { key: k, size: bytes.byteLength, etag: r.etag };
    }
    const r = await this.raw.putObject(this.bucket(ref), k, bytes);
    return { key: k, size: bytes.byteLength, etag: r.etag };
  }

  async writeAtomic(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat> {
    if (this.opts.atomicMode !== "exec-rename" || ref.branch) return this.write(ref, key, data);
    const k = normalizeKey(key);
    const tmp = `.tmp/${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const d = await this.disk(ref.diskId);
    const bytes = toBytes(data);
    await d.putObject(tmp, bytes);
    const dir = k.includes("/") ? k.slice(0, k.lastIndexOf("/")) : ".";
    const res = await d.exec(
      `cd /mnt/archil && mkdir -p ${shellQuote(dir)} && mv -f ${shellQuote(tmp)} ${shellQuote(k)} && (rmdir .tmp 2>/dev/null || true) && sync`,
    );
    if (res.exitCode !== 0) throw new Error(`atomic rename failed (exit ${res.exitCode}): ${res.stderr.slice(-300)}`);
    return { key: k, size: bytes.byteLength };
  }

  async list(ref: WorldRef, prefix = "", opts?: { recursive?: boolean }): Promise<ListResult> {
    if (!ref.branch) {
      const r = await (await this.disk(ref.diskId)).listObjects(prefix, { recursive: opts?.recursive ?? false });
      // Live finding: directories created through a POSIX mount/exec (mkdir, mv) are listed as
      // zero-byte keys ending in "/" (directory markers); directories implied by PutObject are not.
      // They are directories, not objects, so they are dropped here.
      return {
        objects: r.objects.filter((o) => !o.key.endsWith("/")).map((o) => ({ key: o.key, size: o.size, etag: o.etag, modifiedAt: o.lastModified })),
        prefixes: r.commonPrefixes,
      };
    }
    const r = await this.raw.listObjects(this.bucket(ref), prefix, opts?.recursive ?? false);
    return { objects: r.objects.filter((o) => !o.key.endsWith("/")), prefixes: r.prefixes };
  }

  async remove(ref: WorldRef, key: string): Promise<void> {
    const k = normalizeKey(key);
    if (!ref.branch) return (await this.disk(ref.diskId)).deleteObject(k);
    return this.raw.deleteObject(this.bucket(ref), k);
  }

  /**
   * Object-API writes are committed to the disk when the call returns ("This S3
   * view talks directly to the disk and is strongly read-after-write consistent
   * with committed writes"). Flushing a *mounted* writer is a guest-side
   * operation (`fsync`, `archil sync <mnt>`), done through SandboxProvider.exec.
   */
  async flush(_ref: WorldRef): Promise<FlushResult> {
    return { kind: "noop-already-committed" };
  }

  // -------------------------------------------------------------- history
  async checkpoint(ref: WorldRef, name: string): Promise<CheckpointRef> {
    if (!this.opts.checkpointer) {
      throw new ArchilUnsupportedError(
        "disk 1.20.0 has no SDK/REST call that creates a checkpoint; supply a Checkpointer that runs `archil checkpoints create` on a Linux mount",
      );
    }
    await this.opts.checkpointer(await this.disk(ref.diskId), name, ref.branch);
    return { name, world: ref, createdAt: new Date() };
  }

  async readAtCheckpoint(ref: WorldRef, checkpoint: string, key: string): Promise<Uint8Array> {
    return this.raw.getObject(this.bucket(ref), normalizeKey(key), { versionId: checkpoint });
  }

  async branch(ref: WorldRef, opts: { name: string; fromCheckpoint: string }): Promise<BranchInfo> {
    const d = await this.disk(ref.diskId);
    const idempotencyKey = crypto.randomUUID();
    // 409 is returned while the checkpoint is "not yet committed": retry with the same key.
    for (let attempt = 0; ; attempt++) {
      try {
        const b = await d.createBranch({ name: opts.name, fromCheckpoint: opts.fromCheckpoint, fromBranch: ref.branch, idempotencyKey });
        return {
          ref: { diskId: ref.diskId, name: ref.name, branch: b.branch_name },
          fromCheckpoint: b.from_checkpoint_name,
          fromBranch: ref.branch,
          createdAt: new Date(b.created_at),
        };
      } catch (e) {
        const status = (e as { status?: number }).status;
        // 409 means either "name exists" or "checkpoint not yet committed". Only the latter is worth
        // retrying; if the branch already exists (and our idempotency key did not return it), fail now.
        // (Live: without this check a duplicate name burned ~55 s of retries.)
        if (status === 409 && attempt < 10 && !(await d.getBranch(opts.name).then(() => true, () => false))) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
  }

  async listBranches(ref: WorldRef): Promise<BranchInfo[]> {
    const d = await this.disk(ref.diskId);
    const all = await d.listBranches();
    const byFs = new Map(all.map((b) => [b.filesystem_id, b.branch_name] as const));
    return all.map((b) => ({
      ref: { diskId: ref.diskId, name: ref.name, branch: b.branch_name },
      fromCheckpoint: b.from_checkpoint_name,
      fromBranch: b.from_checkpoint_filesystem_id === ref.diskId ? undefined : byFs.get(b.from_checkpoint_filesystem_id),
      createdAt: new Date(b.created_at),
    }));
  }

  // ------------------------------------------------------------ integrity
  async hash(ref: WorldRef, key: string): Promise<string> {
    return sha256(await this.read(ref, key));
  }

  async verifyHash(ref: WorldRef, key: string, sha256Hex: string): Promise<boolean> {
    return (await this.hash(ref, key)) === sha256Hex.toLowerCase();
  }
}
