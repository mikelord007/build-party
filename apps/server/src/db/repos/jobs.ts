import { type JobEvent, JobRecord, transition, type TransitionResult } from "@buildparty/protocol";
import type pg from "pg";
import type { Db, Queryable } from "../db.js";

/**
 * Durable job queue. Two independent fences protect a job:
 * - the protocol `fence` inside the JobRecord (bumped on cancel/retry; worker events must carry it);
 * - the worker lease token (bumped on every claim), so a worker whose lease expired and was recovered
 *   can no longer report progress or results.
 */

export interface LeasedJob {
  job: JobRecord;
  workerId: string;
  leaseToken: number;
  leaseExpiresAt: Date;
}

const ACTIVE_STATUSES = ["planning", "generating", "validating", "committing"] as const;

export async function insertJob(
  q: Queryable,
  a: { record: JobRecord; idempotencyKey: string; deadlineSec?: number },
): Promise<{ job: JobRecord; created: boolean }> {
  const rec = JobRecord.parse(a.record);
  const r = await q.query<{ record: JobRecord }>(
    `INSERT INTO jobs (job_id, creator_id, world_id, branch_id, idempotency_key, base_revision, status, cost_category, fence, retry_count, record, deadline_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $12::int IS NULL THEN NULL ELSE now() + ($12::int * interval '1 second') END)
     ON CONFLICT DO NOTHING RETURNING record`,
    [rec.jobId, rec.creatorId, rec.worldId, rec.branchId, a.idempotencyKey, rec.baseRevision, rec.status, rec.costCategory, rec.fence, rec.retryCount, JSON.stringify(rec), a.deadlineSec ?? null],
  );
  if (r.rows[0]) return { job: r.rows[0].record, created: true };
  const existing = await q.query<{ record: JobRecord }>(`SELECT record FROM jobs WHERE creator_id = $1 AND idempotency_key = $2`, [rec.creatorId, a.idempotencyKey]);
  if (existing.rows[0]) return { job: existing.rows[0].record, created: false };
  throw new Error(`job id ${rec.jobId} already exists with a different idempotency key`);
}

export async function getJob(q: Queryable, jobId: string): Promise<JobRecord | null> {
  const r = await q.query<{ record: JobRecord }>(`SELECT record FROM jobs WHERE job_id = $1`, [jobId]);
  return r.rows[0]?.record ?? null;
}

/** Atomically lease the oldest queued, unleased job (SKIP LOCKED: concurrent workers never share one). */
export async function claimNextJob(q: Queryable, a: { workerId: string; ttlMs: number }): Promise<LeasedJob | null> {
  const r = await q.query<{ record: JobRecord; leaseToken: number; leaseExpiresAt: Date }>(
    `UPDATE jobs SET lease_worker_id = $1, lease_token = lease_token + 1,
                     lease_expires_at = now() + ($2::bigint * interval '1 millisecond'), updated_at = now()
     WHERE job_id = (
       SELECT job_id FROM jobs
       WHERE status = 'queued' AND (lease_worker_id IS NULL OR lease_expires_at <= now())
       ORDER BY created_at, job_id
       FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING record, lease_token AS "leaseToken", lease_expires_at AS "leaseExpiresAt"`,
    [a.workerId, a.ttlMs],
  );
  const row = r.rows[0];
  return row ? { job: row.record, workerId: a.workerId, leaseToken: row.leaseToken, leaseExpiresAt: row.leaseExpiresAt } : null;
}

/** Extend a lease; false when the lease was lost (expired, recovered or re-claimed). */
export async function heartbeatJob(q: Queryable, a: { jobId: string; workerId: string; leaseToken: number; ttlMs: number }): Promise<boolean> {
  const r = await q.query(
    `UPDATE jobs SET lease_expires_at = now() + ($4::bigint * interval '1 millisecond'), updated_at = now()
     WHERE job_id = $1 AND lease_worker_id = $2 AND lease_token = $3 AND lease_expires_at > now()`,
    [a.jobId, a.workerId, a.leaseToken, a.ttlMs],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function releaseJobLease(q: Queryable, a: { jobId: string; workerId: string; leaseToken: number }): Promise<boolean> {
  const r = await q.query(
    `UPDATE jobs SET lease_worker_id = NULL, lease_expires_at = NULL, updated_at = now() WHERE job_id = $1 AND lease_worker_id = $2 AND lease_token = $3`,
    [a.jobId, a.workerId, a.leaseToken],
  );
  return (r.rowCount ?? 0) > 0;
}

export type ApplyJobEventResult =
  | { ok: true; job: JobRecord }
  | { ok: false; error: { code: "notFound" } | { code: "leaseLost" } | Extract<TransitionResult, { ok: false }>["error"] };

async function applyLocked(c: pg.PoolClient, current: JobRecord, event: JobEvent, now: number, clearLease: boolean): Promise<ApplyJobEventResult> {
  const t = transition(current, event, now);
  if (!t.ok) return { ok: false, error: t.error };
  const next = t.job;
  const releaseLease = clearLease || !(ACTIVE_STATUSES as readonly string[]).includes(next.status);
  await c.query(
    `UPDATE jobs SET record = $2, status = $3, fence = $4, retry_count = $5, base_revision = $6, updated_at = now()
       ${releaseLease ? ", lease_worker_id = NULL, lease_expires_at = NULL" : ""}
     WHERE job_id = $1`,
    [next.jobId, JSON.stringify(next), next.status, next.fence, next.retryCount, next.baseRevision],
  );
  await c.query(`INSERT INTO job_events (job_id, type, event, status, fence) VALUES ($1, $2, $3, $4, $5)`, [
    next.jobId,
    event.type,
    JSON.stringify(event),
    next.status,
    next.fence,
  ]);
  return { ok: true, job: next };
}

/**
 * Apply a protocol job event under a row lock. Worker-originated events pass their `lease`; they are
 * rejected with `leaseLost` unless the lease is current and unexpired. User events (accept, cancel,
 * retry) omit it. The lease is dropped when the job leaves the worker-active statuses.
 */
export async function applyJobEvent(
  db: Db,
  a: { jobId: string; event: JobEvent; lease?: { workerId: string; leaseToken: number }; now?: number },
): Promise<ApplyJobEventResult> {
  return db.tx(async (c) => {
    const r = await c.query<{ record: JobRecord; workerId: string | null; leaseToken: number; leaseValid: boolean }>(
      `SELECT record, lease_worker_id AS "workerId", lease_token AS "leaseToken", COALESCE(lease_expires_at > now(), false) AS "leaseValid"
       FROM jobs WHERE job_id = $1 FOR UPDATE`,
      [a.jobId],
    );
    const row = r.rows[0];
    if (!row) return { ok: false, error: { code: "notFound" } };
    if (a.lease && (row.workerId !== a.lease.workerId || row.leaseToken !== a.lease.leaseToken || !row.leaseValid)) {
      return { ok: false, error: { code: "leaseLost" } };
    }
    return applyLocked(c, row.record, a.event, a.now ?? Date.now(), false);
  });
}

export interface RecoveredJob {
  jobId: string;
  action: "released" | "requeued" | "failed";
}

/**
 * Recover jobs whose worker lease expired (crashed / partitioned worker). A job that was only claimed
 * is released back to the queue; a job mid-flight is failed with a retryable `workerLost` error and
 * retried (fence bumped, so the old worker is fenced) while retries remain, otherwise left failed.
 */
export async function recoverExpiredJobLeases(db: Db, options: { now?: number; limit?: number } = {}): Promise<RecoveredJob[]> {
  return db.tx(async (c) => {
    const r = await c.query<{ jobId: string; record: JobRecord }>(
      `SELECT job_id AS "jobId", record FROM jobs
       WHERE lease_worker_id IS NOT NULL AND lease_expires_at <= now()
       ORDER BY lease_expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [options.limit ?? 100],
    );
    const out: RecoveredJob[] = [];
    const now = options.now ?? Date.now();
    for (const { jobId, record } of r.rows) {
      if (!(ACTIVE_STATUSES as readonly string[]).includes(record.status)) {
        await c.query(`UPDATE jobs SET lease_worker_id = NULL, lease_expires_at = NULL, updated_at = now() WHERE job_id = $1`, [jobId]);
        out.push({ jobId, action: "released" });
        continue;
      }
      const failed = await applyLocked(
        c,
        record,
        { type: "fail", error: { code: "workerLost", message: "The worker stopped responding.", retryable: true } },
        now,
        true,
      );
      if (!failed.ok) continue;
      const retried = await applyLocked(c, failed.job, { type: "retry" }, now, true);
      out.push({ jobId, action: retried.ok ? "requeued" : "failed" });
    }
    return out;
  });
}

export async function countActiveJobs(q: Queryable, a: { userId?: string; worldId?: string; excludeTemplateJobs?: boolean }): Promise<number> {
  const r = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM jobs
     WHERE status NOT IN ('applied', 'cancelled', 'failed', 'conflict')
       AND ($1::text IS NULL OR creator_id = $1) AND ($2::text IS NULL OR world_id = $2)
       AND (NOT $3::boolean OR NOT EXISTS (SELECT 1 FROM agent_job_state s WHERE s.job_id = jobs.job_id AND s.kind IN ('world_create', 'world_piece')))`,
    [a.userId ?? null, a.worldId ?? null, a.excludeTemplateJobs === true],
  );
  return r.rows[0]!.n;
}

export async function listJobEvents(q: Queryable, jobId: string): Promise<Array<{ type: string; status: string; fence: number; event: JobEvent }>> {
  const r = await q.query<{ type: string; status: string; fence: number; event: JobEvent }>(
    `SELECT type, status, fence, event FROM job_events WHERE job_id = $1 ORDER BY id`,
    [jobId],
  );
  return r.rows;
}
