import type { Db } from "../db/db.js";
import { acquireWriterLease, releaseWriterLease, renewWriterLease } from "../db/repos/heads.js";
import type { Logger } from "../log/logger.js";

export interface LeaseInfo {
  holderId: string;
  fencingToken: number;
  expiresAt: Date;
  acquiredAt: Date;
  renewals: number;
  lost: boolean;
}

export class LeaseUnavailableError extends Error {
  override readonly name = "LeaseUnavailableError";
  constructor(
    readonly worldId: string,
    readonly branchId: string,
    readonly holderId: string | null,
    readonly expiresAt: Date | null,
  ) {
    super(`branch ${worldId}/${branchId} is being edited by another server process (lease held${expiresAt ? ` until ${expiresAt.toISOString()}` : ""})`);
  }
}

/**
 * The writer lease for one branch: acquired on open, renewed on a timer, released on close. When
 * renewal fails (superseded, or the database is unreachable past the TTL) `onLost` fires once and
 * the holder must stop committing immediately; its fencing token is already rejected by
 * `advanceHead`.
 */
export class WriterLease {
  private timer: NodeJS.Timeout | null = null;
  private info: LeaseInfo;
  private closed = false;

  private constructor(
    private readonly db: Db,
    readonly worldId: string,
    readonly branchId: string,
    info: LeaseInfo,
    private readonly opts: { ttlMs: number; renewMs: number; logger?: Logger | undefined; onLost: (reason: string) => void },
  ) {
    this.info = info;
  }

  static async acquire(
    db: Db,
    a: { worldId: string; branchId: string; holderId: string; ttlMs?: number; renewMs?: number; logger?: Logger | undefined; onLost: (reason: string) => void },
  ): Promise<WriterLease> {
    const ttlMs = a.ttlMs ?? 15_000;
    const r = await acquireWriterLease(db, { worldId: a.worldId, branchId: a.branchId, holderId: a.holderId, ttlMs });
    if (!r.acquired) throw new LeaseUnavailableError(a.worldId, a.branchId, r.holderId, r.expiresAt);
    const lease = new WriterLease(
      db,
      a.worldId,
      a.branchId,
      { holderId: a.holderId, fencingToken: r.fencingToken, expiresAt: r.expiresAt, acquiredAt: new Date(), renewals: 0, lost: false },
      { ttlMs, renewMs: a.renewMs ?? Math.floor(ttlMs / 3), logger: a.logger, onLost: a.onLost },
    );
    lease.schedule();
    return lease;
  }

  get fencingToken(): number {
    return this.info.fencingToken;
  }

  get snapshot(): LeaseInfo {
    return { ...this.info };
  }

  get valid(): boolean {
    return !this.info.lost && !this.closed && this.info.expiresAt.getTime() > Date.now();
  }

  private schedule(): void {
    if (this.closed || this.info.lost) return;
    this.timer = setTimeout(() => void this.renew(), this.opts.renewMs);
    this.timer.unref();
  }

  /** Renew now (also used by tests). Returns false when the lease is lost. */
  async renew(): Promise<boolean> {
    if (this.closed || this.info.lost) return false;
    try {
      const r = await renewWriterLease(this.db, {
        worldId: this.worldId,
        branchId: this.branchId,
        holderId: this.info.holderId,
        fencingToken: this.info.fencingToken,
        ttlMs: this.opts.ttlMs,
      });
      if (!r.renewed) {
        this.markLost("superseded by another writer");
        return false;
      }
      this.info = { ...this.info, expiresAt: r.expiresAt, renewals: this.info.renewals + 1 };
      this.schedule();
      return true;
    } catch (err) {
      this.opts.logger?.warn("writer lease renewal failed", { err, worldId: this.worldId, branchId: this.branchId });
      if (this.info.expiresAt.getTime() <= Date.now()) {
        this.markLost("renewal failed past expiry");
        return false;
      }
      this.schedule();
      return true;
    }
  }

  /** Mark lost (e.g. `advanceHead` reported `fenced`). Idempotent; fires `onLost` once. */
  markLost(reason: string): void {
    if (this.info.lost || this.closed) return;
    this.info = { ...this.info, lost: true };
    if (this.timer) clearTimeout(this.timer);
    this.opts.logger?.warn("writer lease lost", { worldId: this.worldId, branchId: this.branchId, reason });
    this.opts.onLost(reason);
  }

  async release(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.info.lost) return;
    await releaseWriterLease(this.db, {
      worldId: this.worldId,
      branchId: this.branchId,
      holderId: this.info.holderId,
      fencingToken: this.info.fencingToken,
    }).catch((err) => this.opts.logger?.warn("writer lease release failed", { err }));
  }
}
