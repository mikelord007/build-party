/**
 * Persistence for Livepeer runs: one record per (job, step) generation intent. It makes generation
 * idempotent (a retry or a restarted server resumes the recorded run instead of paying again) and
 * carries the daily budget: today's spend = settled cost of started runs + the cap reserved by runs
 * still in flight. Production rows live in `provider_tasks` (provider 'livepeer'; the record is the
 * `request` JSON), so no migration is needed. Day boundaries are UTC.
 */
import type { Db, Queryable } from "../../db/db.js";

export type RunState = "planning" | "planned" | "refused" | "starting" | "running" | "done" | "downloaded" | "failed" | "cancelled";

export interface LivepeerRunRecord {
  key: string;
  jobId: string;
  userId: string | null;
  /** Idempotency key sent to submit_plan (derived from key). */
  requestKey: string;
  kind: "text" | "image";
  model: string;
  state: RunState;
  runId?: string;
  planHash?: string;
  /** Priced total from submit_plan. */
  totalUsd?: number;
  /** cap_usd sent to start_run (reserved while in flight). */
  capUsd?: number;
  etaSeconds?: number;
  /** ms epoch when start_run was (about to be) sent: the run counts against that day's budget. */
  startedAt?: number;
  assetId?: string;
  /** Settled cost reported by Livepeer (spent_usd / asset cost_usd). */
  costUsd?: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BudgetLimits {
  dailyCapUsd: number;
  dailyGenerationsPerUser: number;
}

export interface Usage {
  /** Settled (or, when unknown, priced) cost of runs started today, excluding in-flight ones. */
  spentUsd: number;
  /** Caps reserved by runs started today and still in flight. */
  reservedUsd: number;
  /** Generations started today by this user (when a userId was given). */
  userCount: number;
  /** Runs started today (all users). */
  runs: number;
}

export type ReserveResult = { ok: true } | { ok: false; reason: "dailyCap" | "userCount"; usage: Usage };

export interface LivepeerStore {
  get(key: string): Promise<LivepeerRunRecord | undefined>;
  put(rec: LivepeerRunRecord): Promise<void>;
  /** Atomically check today's caps (counting in-flight reservations) and, when they hold, save `rec` (state "starting"). */
  reserve(rec: LivepeerRunRecord, limits: BudgetLimits): Promise<ReserveResult>;
  usage(userId?: string | null, now?: number): Promise<Usage>;
  /** Records of a job that may still hold a running Livepeer run. */
  openForJob(jobId: string): Promise<LivepeerRunRecord[]>;
}

const IN_FLIGHT: ReadonlySet<RunState> = new Set(["starting", "running"]);
const STARTED: ReadonlySet<RunState> = new Set(["starting", "running", "done", "downloaded", "failed", "cancelled"]);

export function utcDayStart(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function usageOf(recs: Iterable<LivepeerRunRecord>, userId: string | null | undefined, now = Date.now()): Usage {
  const day = utcDayStart(now);
  const u: Usage = { spentUsd: 0, reservedUsd: 0, userCount: 0, runs: 0 };
  for (const r of recs) {
    if (!STARTED.has(r.state) || (r.startedAt ?? 0) < day) continue;
    u.runs++;
    if (userId && r.userId === userId) u.userCount++;
    if (IN_FLIGHT.has(r.state)) u.reservedUsd += r.capUsd ?? r.totalUsd ?? 0;
    else u.spentUsd += r.costUsd ?? r.totalUsd ?? 0;
  }
  u.spentUsd = Math.round(u.spentUsd * 100) / 100;
  u.reservedUsd = Math.round(u.reservedUsd * 100) / 100;
  return u;
}

export function overLimits(u: Usage, add: number, limits: BudgetLimits): "dailyCap" | "userCount" | null {
  if (u.spentUsd + u.reservedUsd + add > limits.dailyCapUsd + 1e-9) return "dailyCap";
  if (u.userCount >= limits.dailyGenerationsPerUser) return "userCount";
  return null;
}

export class MemoryLivepeerStore implements LivepeerStore {
  readonly records = new Map<string, LivepeerRunRecord>();
  async get(key: string) {
    const r = this.records.get(key);
    return r ? structuredClone(r) : undefined;
  }
  async put(rec: LivepeerRunRecord) {
    this.records.set(rec.key, structuredClone(rec));
  }
  async reserve(rec: LivepeerRunRecord, limits: BudgetLimits): Promise<ReserveResult> {
    const usage = usageOf([...this.records.values()].filter((r) => r.key !== rec.key), rec.userId, rec.startedAt);
    const over = overLimits(usage, rec.capUsd ?? rec.totalUsd ?? 0, limits);
    if (over) return { ok: false, reason: over, usage };
    this.records.set(rec.key, structuredClone(rec));
    return { ok: true };
  }
  async usage(userId?: string | null, now?: number) {
    return usageOf(this.records.values(), userId, now);
  }
  async openForJob(jobId: string) {
    return [...this.records.values()].filter((r) => r.jobId === jobId && r.runId && IN_FLIGHT.has(r.state)).map((r) => structuredClone(r));
  }
}

/** provider_tasks.status for a record state. */
function statusOf(s: RunState): string {
  if (s === "planning" || s === "planned") return "sending";
  if (s === "starting" || s === "running" || s === "done") return "in_progress";
  if (s === "downloaded") return "succeeded";
  if (s === "cancelled") return "cancelled";
  return "failed";
}

/** Serialises budget checks across processes (same idea as the quota lock). */
const LIVEPEER_BUDGET_LOCK = 0x6270_6c70; // "bplp"

export class PgLivepeerStore implements LivepeerStore {
  /** `linkJobs: false` stores job_id NULL (tests without job rows). */
  constructor(
    private readonly db: Db,
    private readonly o: { linkJobs?: boolean } = {},
  ) {}

  private args(rec: LivepeerRunRecord): unknown[] {
    return [rec.key, rec.runId ?? `pending:${rec.key}`, this.o.linkJobs === false ? null : rec.jobId, rec.kind === "image" ? "image-to-3d" : "text-to-3d", statusOf(rec.state), JSON.stringify(rec)];
  }

  private static UPSERT = `INSERT INTO provider_tasks (id, provider, external_id, job_id, kind, status, request)
     VALUES ($1, 'livepeer', $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET external_id = EXCLUDED.external_id, status = EXCLUDED.status, request = EXCLUDED.request, updated_at = now()`;

  async get(key: string) {
    const r = await this.db.query<{ request: LivepeerRunRecord }>(`SELECT request FROM provider_tasks WHERE id = $1 AND provider = 'livepeer'`, [key]);
    return r.rows[0]?.request;
  }

  async put(rec: LivepeerRunRecord) {
    await this.db.query(PgLivepeerStore.UPSERT, this.args(rec));
  }

  private static async todays(q: Queryable, now: number): Promise<LivepeerRunRecord[]> {
    // Started today (startedAt is in the record); created_at bounds the scan (a run is created before it starts).
    const r = await q.query<{ request: LivepeerRunRecord }>(
      `SELECT request FROM provider_tasks WHERE provider = 'livepeer' AND created_at >= to_timestamp($1 / 1000.0) - interval '1 day'
         AND (request->>'startedAt') IS NOT NULL AND (request->>'startedAt')::bigint >= $1`,
      [utcDayStart(now)],
    );
    return r.rows.map((x) => x.request);
  }

  async reserve(rec: LivepeerRunRecord, limits: BudgetLimits): Promise<ReserveResult> {
    return this.db.tx(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock($1)`, [LIVEPEER_BUDGET_LOCK]);
      const usage = usageOf((await PgLivepeerStore.todays(c, rec.startedAt ?? Date.now())).filter((r) => r.key !== rec.key), rec.userId, rec.startedAt);
      const over = overLimits(usage, rec.capUsd ?? rec.totalUsd ?? 0, limits);
      if (over) return { ok: false as const, reason: over, usage };
      await c.query(PgLivepeerStore.UPSERT, this.args(rec));
      return { ok: true as const };
    });
  }

  async usage(userId?: string | null, now = Date.now()) {
    return usageOf(await PgLivepeerStore.todays(this.db, now), userId, now);
  }

  async openForJob(jobId: string) {
    const r = await this.db.query<{ request: LivepeerRunRecord }>(`SELECT request FROM provider_tasks WHERE provider = 'livepeer' AND request->>'jobId' = $1 AND status = 'in_progress'`, [jobId]);
    return r.rows.map((x) => x.request).filter((x) => x.runId && IN_FLIGHT.has(x.state));
  }
}
