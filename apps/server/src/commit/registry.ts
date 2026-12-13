import { randomBytes } from "node:crypto";
import type { AttributedProposal, JobProgress, TerrainDescriptor } from "@buildparty/protocol";
import type { z } from "zod";
import type { Db } from "../db/db.js";
import { listPendingOutbox, markOutboxDelivered, type OutboxRow } from "../db/repos/heads.js";
import type { Logger } from "../log/logger.js";
import type { DiskWorldStorage } from "../storage/disk-storage.js";
import type { ServerPrefabs } from "../world/prefabs.js";
import { type CommitAsset, CommitService, type OpResult, type StoredCommitResult } from "./commit-service.js";
import { WriterLease } from "./lease.js";

export type JobProgressPayload = z.infer<typeof JobProgress>;

/** Shared, prompt-free job summary shown to everyone in the room. */
export interface JobSummary {
  jobId: string;
  creatorId: string;
  status: string;
  progress: number;
  /** Short public label (never the private prompt text). */
  label: string;
}

export type BranchEvent =
  | { type: "committed"; result: StoredCommitResult }
  | { type: "leaseLost"; reason: string }
  | { type: "jobProgress"; creatorId: string; progress: JobProgressPayload }
  | { type: "jobSummary"; jobId: string; summary: JobSummary | null }
  | { type: "closing" };

/**
 * One open branch in this process: the writer lease plus the commit service (authoritative state,
 * op log, undo stacks). Rooms, REST restore and agent submissions all commit through it.
 */
export class BranchHost {
  private readonly listeners = new Set<(e: BranchEvent) => void>();
  private lastEmitted: number;
  refs = 0;
  dead = false;
  readonly openedAt = Date.now();
  readonly reconcileReport: Awaited<ReturnType<CommitService["reconcile"]>> | null;

  constructor(
    readonly service: CommitService,
    readonly lease: WriterLease,
    private readonly db: Db,
    private readonly logger: Logger | undefined,
    reconcileReport: Awaited<ReturnType<CommitService["reconcile"]>> | null,
  ) {
    this.lastEmitted = service.head.revision;
    this.reconcileReport = reconcileReport;
  }

  get worldId(): string {
    return this.service.worldId;
  }
  get branchId(): string {
    return this.service.branchId;
  }

  subscribe(fn: (e: BranchEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: BranchEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        this.logger?.error("branch listener failed", { err });
      }
    }
  }

  /** Commit through the service with this process's fencing token; broadcast what became durable. */
  async commit(proposals: AttributedProposal[], assets?: CommitAsset[], hooks?: Parameters<CommitService["commit"]>[0]["hooks"]): Promise<OpResult[]> {
    if (this.dead || !this.lease.valid) {
      return proposals.slice(0, 1).map((p) => ({ status: "fenced" as const, operationId: p.operationId }));
    }
    const results = await this.service.commit({
      worldId: this.worldId,
      branchId: this.branchId,
      proposals,
      ...(assets ? { assets } : {}),
      fencingToken: this.lease.fencingToken,
      ...(hooks ? { hooks } : {}),
    });
    const delivered: number[] = [];
    for (const r of results) {
      if (r.status === "committed") {
        this.emitCommitted(r);
        delivered.push(r.outboxId);
      } else if (r.status === "fenced") {
        this.lease.markLost("fenced by advanceHead");
      }
    }
    if (delivered.length > 0) await markOutboxDelivered(this.db, delivered).catch((err) => this.logger?.warn("outbox mark failed", { err }));
    return results;
  }

  private emitCommitted(r: StoredCommitResult): void {
    if (r.revision <= this.lastEmitted) return;
    this.lastEmitted = r.revision;
    this.emit({ type: "committed", result: { revision: r.revision, revisionId: r.revisionId, manifestHash: r.manifestHash, operation: r.operation } });
  }

  /** Deliver an outbox row (idempotent: revisions already broadcast are skipped). */
  deliverOutbox(row: OutboxRow): void {
    if (row.revisionNumber === null || row.revisionNumber <= this.lastEmitted) return;
    for (let r = this.lastEmitted + 1; r <= row.revisionNumber; r++) {
      const op = this.service.operationAt(r);
      if (op) this.emitCommitted(op);
    }
  }
}

export interface RegistryOptions {
  db: Db;
  storage: DiskWorldStorage;
  logger?: Logger | undefined;
  prefabs?: ServerPrefabs | undefined;
  /** Unique per process (lease holder id). */
  holderId?: string;
  leaseTtlMs?: number;
  leaseRenewMs?: number;
  /** Outbox poll interval (ms); 0 disables the dispatcher. */
  outboxPollMs?: number;
}

/** Open branches of this process, ref-counted. A second process cannot open a branch this one holds. */
export class BranchHostRegistry {
  readonly holderId: string;
  private readonly hosts = new Map<string, BranchHost>();
  private readonly opening = new Map<string, Promise<BranchHost>>();
  private outboxTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(readonly opts: RegistryOptions) {
    this.holderId = opts.holderId ?? `srv-${process.pid}-${randomBytes(4).toString("hex")}`;
    const poll = opts.outboxPollMs ?? 1_000;
    if (poll > 0) {
      this.outboxTimer = setInterval(() => void this.dispatchOutbox(), poll);
      this.outboxTimer.unref();
    }
  }

  private key(worldId: string, branchId: string): string {
    return `${worldId}/${branchId}`;
  }

  get(worldId: string, branchId: string): BranchHost | undefined {
    const h = this.hosts.get(this.key(worldId, branchId));
    return h && !h.dead ? h : undefined;
  }

  list(): BranchHost[] {
    return [...this.hosts.values()].filter((h) => !h.dead);
  }

  /** Open (or share) a branch. Throws LeaseUnavailableError when another process holds it. */
  async acquire(worldId: string, branchId: string, o: { initialTerrain?: TerrainDescriptor } = {}): Promise<BranchHost> {
    if (this.closed) throw new Error("registry closed");
    const k = this.key(worldId, branchId);
    const existing = this.get(worldId, branchId);
    if (existing) {
      existing.refs += 1;
      return existing;
    }
    let p = this.opening.get(k);
    if (!p) {
      p = this.open(worldId, branchId, o).finally(() => this.opening.delete(k));
      this.opening.set(k, p);
    }
    const host = await p;
    host.refs += 1;
    return host;
  }

  private async open(worldId: string, branchId: string, o: { initialTerrain?: TerrainDescriptor }): Promise<BranchHost> {
    const w = await this.opts.db.query<{ diskId: string }>(`SELECT storage_disk_id AS "diskId" FROM worlds WHERE id = $1`, [worldId]);
    const diskId = w.rows[0]?.diskId;
    if (!diskId) throw new Error(`world ${worldId} not found`);
    let hostRef: BranchHost | null = null;
    const lease = await WriterLease.acquire(this.opts.db, {
      worldId,
      branchId,
      holderId: this.holderId,
      ...(this.opts.leaseTtlMs ? { ttlMs: this.opts.leaseTtlMs } : {}),
      ...(this.opts.leaseRenewMs ? { renewMs: this.opts.leaseRenewMs } : {}),
      logger: this.opts.logger,
      onLost: (reason) => {
        const h = hostRef;
        if (!h) return;
        h.dead = true;
        h.service.close({ leaseLost: true });
        if (this.hosts.get(this.key(worldId, branchId)) === h) this.hosts.delete(this.key(worldId, branchId));
        h.emit({ type: "leaseLost", reason });
      },
    });
    try {
      const service = await CommitService.open({
        db: this.opts.db,
        disk: this.opts.storage.open(diskId),
        worldId,
        branchId,
        logger: this.opts.logger,
        prefabs: this.opts.prefabs,
        ...(o.initialTerrain ? { initialTerrain: o.initialTerrain } : {}),
      });
      const report = service.head.revision > 0 ? await service.reconcile().catch(() => null) : null;
      const host = new BranchHost(service, lease, this.opts.db, this.opts.logger, report);
      hostRef = host;
      this.hosts.set(this.key(worldId, branchId), host);
      return host;
    } catch (err) {
      await lease.release();
      throw err;
    }
  }

  /** Drop a reference; the last one drains commits, syncs world.json and releases the lease. */
  async release(host: BranchHost): Promise<void> {
    host.refs = Math.max(0, host.refs - 1);
    if (host.refs > 0) return;
    await this.closeHost(host);
  }

  private async closeHost(host: BranchHost): Promise<void> {
    const k = this.key(host.worldId, host.branchId);
    if (this.hosts.get(k) === host) this.hosts.delete(k);
    host.emit({ type: "closing" });
    await host.service.drain();
    host.service.close();
    if (!host.dead) await host.service.syncWorldIndex().catch(() => undefined);
    host.dead = true;
    await host.lease.release();
  }

  /** Deliver undelivered outbox rows to open branches (idempotent) and mark them delivered. */
  async dispatchOutbox(): Promise<number> {
    let rows: OutboxRow[];
    try {
      rows = await listPendingOutbox(this.opts.db, 200);
    } catch {
      return 0;
    }
    if (rows.length === 0) return 0;
    for (const row of rows) this.get(row.worldId, row.branchId)?.deliverOutbox(row);
    await markOutboxDelivered(
      this.opts.db,
      rows.map((r) => r.id),
    ).catch(() => undefined);
    return rows.length;
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    await Promise.all([...this.opening.values()].map((p) => p.catch(() => null)));
    await Promise.all(this.list().map((h) => this.closeHost(h)));
  }
}
