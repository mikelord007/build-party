import type { Queryable } from "../db.js";

export interface UsageEntry {
  jobId: string;
  /** Separate billable parts of one job (e.g. `ai`, `meshy`); each is recorded at most once. */
  category?: string;
  userId: string;
  worldId: string;
  provider: string;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostMicros?: number;
  /** UTC day (YYYY-MM-DD); defaults to today in UTC on the database clock. */
  day?: string;
}

/** Idempotent per (jobId, category): a retried report never bills twice. */
export async function recordUsage(q: Queryable, e: UsageEntry): Promise<{ recorded: boolean }> {
  const r = await q.query(
    `INSERT INTO usage_ledger (job_id, category, user_id, world_id, day, provider, input_tokens, output_tokens, estimated_cost_micros)
     VALUES ($1, $2, $3, $4, COALESCE($5::date, (now() AT TIME ZONE 'utc')::date), $6, $7, $8, $9)
     ON CONFLICT (job_id, category) DO NOTHING`,
    [e.jobId, e.category ?? "job", e.userId, e.worldId, e.day ?? null, e.provider, e.inputTokens ?? 0, e.outputTokens ?? 0, e.estimatedCostMicros ?? 0],
  );
  return { recorded: (r.rowCount ?? 0) > 0 };
}

export interface UsageTotals {
  jobs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostMicros: number;
}

export async function dailyUsage(q: Queryable, a: { userId?: string; worldId?: string; day?: string }): Promise<UsageTotals> {
  const r = await q.query<UsageTotals>(
    `SELECT count(DISTINCT job_id)::int AS jobs, COALESCE(sum(input_tokens), 0)::bigint AS "inputTokens",
            COALESCE(sum(output_tokens), 0)::bigint AS "outputTokens", COALESCE(sum(estimated_cost_micros), 0)::bigint AS "estimatedCostMicros"
     FROM usage_ledger
     WHERE day = COALESCE($3::date, (now() AT TIME ZONE 'utc')::date)
       AND ($1::text IS NULL OR user_id = $1) AND ($2::text IS NULL OR world_id = $2)`,
    [a.userId ?? null, a.worldId ?? null, a.day ?? null],
  );
  return r.rows[0]!;
}
