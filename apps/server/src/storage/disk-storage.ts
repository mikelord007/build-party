import path from "node:path";
import {
  ArchilStorageProvider,
  archilOptionsFromEnv,
  createOperationLog,
  LocalStorageProvider,
  type OperationEvent,
  type OperationLog,
  sanitizeId,
  StorageError,
  type StorageProvider,
  WorldDisk,
} from "@buildparty/archil";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { WorldDiskLocator, WorldStorage } from "./world-storage.js";

/**
 * Bounded in-memory ring of provider operations plus a batched, best-effort audit trail in
 * `storage_operations`. One instance per process, subscribed to the single provider operation log.
 */
export class StorageOperationRecorder {
  private readonly ring: OperationEvent[] = [];
  private pending: OperationEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private db: Db | null = null;
  private flushing: Promise<void> | null = null;
  private readonly unsubscribe: () => void;

  constructor(
    log: OperationLog,
    private readonly opts: { capacity?: number; flushMs?: number; maxBatch?: number; logger?: Logger } = {},
  ) {
    this.unsubscribe = log.subscribe((e) => this.record(e));
  }

  /** Start writing the audit trail to the database (batched every `flushMs`). */
  attachDb(db: Db): void {
    this.db = db;
    if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), this.opts.flushMs ?? 2_000);
      this.timer.unref();
    }
  }

  private record(e: OperationEvent): void {
    this.ring.push(e);
    if (this.ring.length > (this.opts.capacity ?? 2_000)) this.ring.shift();
    if (this.db) {
      this.pending.push(e);
      if (this.pending.length > 10_000) this.pending.splice(0, this.pending.length - 10_000);
    }
  }

  /** Most recent operations (oldest first), optionally only those touching one disk. */
  tail(limit = 50, diskId?: string): OperationEvent[] {
    const tag = diskId ? sanitizeId(diskId) : null;
    const out: OperationEvent[] = [];
    for (let i = this.ring.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.ring[i]!;
      if (tag === null || e.target === tag || e.target.startsWith(`${tag}:`) || e.target.startsWith(`${tag}@`)) out.push(e);
    }
    return out.reverse();
  }

  async flush(): Promise<void> {
    if (!this.db || this.pending.length === 0) return;
    if (this.flushing) return this.flushing;
    const db = this.db;
    const batch = this.pending.splice(0, this.opts.maxBatch ?? 500);
    this.flushing = (async () => {
      try {
        const cols = 9;
        const values: unknown[] = [];
        const rows = batch.map((e, i) => {
          const tag = /^[^:@]+/.exec(e.target)?.[0] ?? null;
          values.push(new Date(e.at), e.provider, e.op.slice(0, 64), e.target.slice(0, 300), tag, e.ms, e.ok, e.attempts, e.error ?? null);
          const b = i * cols;
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`;
        });
        await db.query(`INSERT INTO storage_operations (at, provider, op, target, disk_tag, ms, ok, attempts, error) VALUES ${rows.join(", ")}`, values);
      } catch (err) {
        this.opts.logger?.warn("storage audit trail write failed (operations dropped)", { err, count: batch.length });
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush().catch(() => {});
    this.db = null;
    this.unsubscribe();
  }
}

/**
 * World storage backed by `@buildparty/archil`: the local provider (`.data/disks`, labelled
 * `local`) or managed Archil disks (labelled `archil`). Every world gets its own disk.
 */
export class DiskWorldStorage implements WorldStorage {
  readonly provider: "local" | "archil";
  readonly recorder: StorageOperationRecorder;
  private readonly disks = new Map<string, WorldDisk>();

  constructor(
    readonly storage: StorageProvider,
    readonly region: string,
    recorder?: StorageOperationRecorder,
  ) {
    this.provider = storage.provider;
    this.recorder = recorder ?? new StorageOperationRecorder(storage.log);
  }

  static local(root: string, logger?: Logger): DiskWorldStorage {
    const log = createOperationLog();
    const recorder = new StorageOperationRecorder(log, logger ? { logger } : {});
    return new DiskWorldStorage(new LocalStorageProvider({ root, log }), "local", recorder);
  }

  static archil(env: NodeJS.ProcessEnv, logger?: Logger): DiskWorldStorage {
    const log = createOperationLog();
    const recorder = new StorageOperationRecorder(log, logger ? { logger } : {});
    const opts = archilOptionsFromEnv(env);
    return new DiskWorldStorage(new ArchilStorageProvider({ ...opts, log }), opts.region, recorder);
  }

  async createWorldDisk(input: { worldId: string; ownerId: string }): Promise<WorldDiskLocator> {
    const name = `bp-${input.worldId}`.slice(0, 63);
    try {
      const rec = await this.storage.createDisk(name);
      return { provider: rec.provider, diskId: rec.diskId, region: rec.region };
    } catch (err) {
      // Idempotent retry (e.g. the API crashed after the provider created the disk): reuse it.
      if (!(err instanceof StorageError && err.code === "AlreadyExists")) throw err;
      const found = (await this.storage.listDisks(name)).find((d) => d.name === name);
      if (!found) throw err;
      return { provider: found.provider, diskId: found.diskId, region: found.region };
    }
  }

  async deleteWorldDisk(locator: WorldDiskLocator): Promise<void> {
    this.disks.delete(locator.diskId);
    // --- branching: a fork world lives on a BRANCH of its parent's disk (`<diskId>@<branch>`).
    // Branches cannot be deleted individually, and deleting the disk would destroy the parent:
    // never delete anything for a branch locator.
    if (parseDiskLocator(locator.diskId).branch) return;
    // --- end branching
    await this.storage.deleteDisk(locator.diskId);
  }

  /**
   * The world disk API for a disk (cached: one blob cache per disk). `<diskId>@<branch>` (a fork
   * world on a storage branch) opens that branch; a malformed locator throws, it never falls back
   * to the root.
   */
  open(diskId: string): WorldDisk {
    let d = this.disks.get(diskId);
    if (!d) {
      // --- branching: branch-aware locators
      const loc = parseDiskLocator(diskId);
      d = new WorldDisk(this.storage, loc.branch ? { diskId: loc.diskId, branch: loc.branch } : { diskId: loc.diskId }, { cache: { maxBytes: 32 * 1024 * 1024 } });
      // --- end branching
      this.disks.set(diskId, d);
    }
    return d;
  }
}

// --- branching: world storage locators
const BRANCH_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** `<diskId>` (root) or `<diskId>@<branch>`; strict: anything else throws. */
export function parseDiskLocator(locator: string): { diskId: string; branch: string | null } {
  const at = locator.indexOf("@");
  if (at < 0) {
    if (!locator) throw new Error("empty disk locator");
    return { diskId: locator, branch: null };
  }
  const diskId = locator.slice(0, at);
  const branch = locator.slice(at + 1);
  if (!diskId || !BRANCH_NAME_RE.test(branch)) throw new Error("malformed disk locator");
  return { diskId, branch };
}

export function formatDiskLocator(diskId: string, branch: string | null | undefined): string {
  if (!branch) return diskId;
  if (!BRANCH_NAME_RE.test(branch) || diskId.includes("@")) throw new Error("malformed disk locator");
  return `${diskId}@${branch}`;
}
// --- end branching

/** True when the storage can hold world content (revisions, blobs). */
export function isDiskStorage(s: WorldStorage): s is DiskWorldStorage {
  return s instanceof DiskWorldStorage;
}

export function defaultDiskRoot(dataDir: string): string {
  return path.join(dataDir, "disks");
}
