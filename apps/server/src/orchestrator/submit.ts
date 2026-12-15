/**
 * Job submission: quotas (rate, concurrency, daily generations and spend), prompt normalisation,
 * the frozen selection exactly as submitted, idempotency, and the immediate response.
 */
import { createJobRecord, type CostCategory, type HighCostEstimate, type JobRecord, type SelectionContext } from "@buildparty/protocol";
import type { ServerConfig } from "../config/config.js";
import type { Db, Queryable } from "../db/db.js";
import { countActiveJobs, insertJob } from "../db/repos/jobs.js";
import { dailyUsage } from "../db/repos/usage.js";
import { ApiError } from "../http/errors.js";
import type { Plan } from "./plan.js";
import { type AgentJobKind, addThreadMessage, insertAgentState, type JobOptions, type PlanMeta } from "./store.js";

export type QuotaReason = "dailyGenerationsUser" | "dailyGenerationsWorld" | "concurrencyUser" | "concurrencyWorld" | "concurrencyGlobal" | "dailySpendUser" | "dailySpendGlobal";

/** A typed quota rejection (HTTP 429 `rateLimited`, `details.reason` says which). */
export class QuotaError extends ApiError {
  constructor(
    readonly reason: QuotaReason,
    message: string,
    details: Record<string, unknown>,
  ) {
    super(429, "rateLimited", message, { reason, ...details });
  }
}

/** Collapse whitespace and strip control characters; keep the player's words otherwise intact. */
export function normalisePrompt(p: string): string {
  return p
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2000);
}

/** Rough cost category before planning (the plan refines it). */
export function estimateCost(prompt: string, hint?: CostCategory): CostCategory {
  if (hint) return hint;
  const p = prompt.toLowerCase();
  if (/\b(generate|sculpt|model of|3d model|statue of)\b/.test(p)) return "expensive";
  if (/\b(forest|village|castle|island|world|city)\b/.test(p)) return "standard";
  if (/\b(paint|colou?r|bigger|smaller|delete|remove|undo|rename|rotate)\b/.test(p)) return "free";
  return "cheap";
}

// ---------------------------------------------------------------------------------------------
// High-cost confirmation gate (generic: prompt jobs today, alternatives / fan-out callers too)
// ---------------------------------------------------------------------------------------------

/** Rough planning cost per job by category (USD; upper estimates for a real model). */
const PLANNING_USD: Record<CostCategory, number> = { free: 0.01, cheap: 0.03, standard: 0.1, expensive: 0.1 };
const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, twenty: 20, fifty: 50, hundred: 100 };
const COUNT = "(\\d{1,4}|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|twenty|fifty|hundred)";

function countBefore(text: string, noun: RegExp): number | null {
  const m = new RegExp(`\\b${COUNT}\\s+(?:[a-z-]+\\s+){0,3}?(?:${noun.source})`, "i").exec(text);
  if (!m) return null;
  const w = m[1]!.toLowerCase();
  return /^\d+$/.test(w) ? Number(w) : (NUMBER_WORDS[w] ?? null);
}

/**
 * Estimate what a request will start: expensive generations (text-to-3D models, multiplied by any
 * requested alternatives / variations) and a rough USD figure. `fanOut` lets callers that know the
 * exact multiplicity (e.g. "request N alternatives") pass it instead of reading the prompt.
 */
export function estimateJobCost(config: ServerConfig, a: { prompt: string; costCategory: CostCategory; fanOut?: number; generations?: number }): HighCostEstimate {
  const text = a.prompt.toLowerCase();
  const alternatives = /\b(alternatives?|variations?|versions|options|variants)\b/.test(text) ? (countBefore(text, /alternatives?|variations?|versions|options|variants/) ?? 3) : 1;
  const fanOut = Math.max(1, Math.min(100, Math.floor(a.fanOut ?? alternatives)));
  const items = a.costCategory === "expensive" ? Math.max(1, Math.min(100, countBefore(text, /models?|statues?|sculptures?|figures?|creatures?|characters?|[a-z]+s\b/) ?? 1)) : 0;
  // Every alternative is a separate generation (a worker run per variant even for procedural kinds).
  const generations = Math.max(0, Math.floor(a.generations ?? (fanOut > 1 ? Math.max(1, items) * fanOut : items)));
  const Q = config.quotas;
  const estimatedUsd = Math.round((PLANNING_USD[a.costCategory] * fanOut + generations * Q.assetGenerationCostUsd) * 100) / 100;
  return { costCategory: a.costCategory, generations, estimatedUsd, thresholdUsd: Q.highCostConfirmUsd, thresholdGenerations: Q.highCostConfirmGenerations, ...(fanOut > 1 ? { alternatives: fanOut } : {}) };
}

/** Over a threshold, or any alternatives fan-out (the alternatives service always requires the confirmation). */
export function needsHighCostConfirmation(e: HighCostEstimate): boolean {
  return e.generations > e.thresholdGenerations || e.estimatedUsd > e.thresholdUsd || (e.alternatives ?? 1) > 1;
}

/** Refuse a high-cost request the user has not explicitly confirmed (HTTP 402, typed, with the estimate). */
export function requireHighCostConfirmation(e: HighCostEstimate, confirmed: boolean | undefined): void {
  if (confirmed === true || !needsHighCostConfirmation(e)) return;
  throw new ApiError(
    402,
    "highCostConfirmationRequired",
    `This request could start ${e.generations} expensive generation${e.generations === 1 ? "" : "s"} (about $${e.estimatedUsd.toFixed(2)}). Confirm to go ahead.`,
    { estimate: e, confirmField: "confirmHighCost" },
  );
}

/**
 * Cost of an accepted plan: each `generateModel` step is one expensive generation, multiplied by
 * the largest `requestAlternatives` fan-out in the plan. Used to gate high-cost plans AFTER
 * planning (the submit-time gate only sees the prompt).
 */
export function planCostEstimate(config: ServerConfig, plan: Pick<Plan, "steps" | "costCategory">): HighCostEstimate {
  let models = 0;
  let fanOut = 1;
  for (const s of plan.steps) {
    if (s.tool === "generateModel") models += 1;
    else if (s.tool === "requestAlternatives") {
      let n = 2;
      try {
        const c = (JSON.parse(s.argsJson) as { count?: unknown }).count;
        if (typeof c === "number" && Number.isFinite(c)) n = c;
      } catch {
        /* invalid args are rejected by plan validation */
      }
      fanOut = Math.max(fanOut, Math.min(100, Math.floor(n)));
    }
  }
  return estimateJobCost(config, { prompt: "", costCategory: plan.costCategory, fanOut, generations: fanOut > 1 ? Math.max(1, models) * fanOut : models });
}

/**
 * Daily spend headroom for one more costly step (checked between steps of a running job): null when
 * `addUsd` still fits under both caps, else the quota that would be crossed.
 */
export async function spendCapCrossed(q: Queryable, config: ServerConfig, a: { userId: string; addUsd: number }): Promise<{ reason: "dailySpendUser" | "dailySpendGlobal"; capUsd: number; spentUsd: number } | null> {
  const Q = config.quotas;
  const [u, g] = await Promise.all([dailyUsage(q, { userId: a.userId }), dailyUsage(q, {})]);
  const spentUser = Number(u.estimatedCostMicros) / 1e6;
  const spentAll = Number(g.estimatedCostMicros) / 1e6;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  if (spentUser + a.addUsd > Q.dailySpendCapPerUserUsd) return { reason: "dailySpendUser", capUsd: Q.dailySpendCapPerUserUsd, spentUsd: r2(spentUser) };
  if (spentAll + a.addUsd > Q.dailySpendCapGlobalUsd) return { reason: "dailySpendGlobal", capUsd: Q.dailySpendCapGlobalUsd, spentUsd: r2(spentAll) };
  return null;
}

/**
 * Provider circuit breaker: when the most recent agent outcomes (last 2 minutes, all processes)
 * are all `agentUnavailable` failures, refuse new submits with 503 `agentUnavailable` instead of
 * queueing jobs that will fail the same way. Any job that got past planning closes it again.
 */
export async function checkAgentAvailable(q: Queryable, window = 3): Promise<void> {
  const r = await q.query<{ code: string | null; status: string }>(
    `SELECT record->'error'->>'code' AS code, status FROM jobs
     WHERE updated_at > now() - interval '2 minutes' AND status IN ('failed', 'generating', 'validating', 'preview', 'committing', 'applied')
     ORDER BY updated_at DESC LIMIT $1`,
    [window],
  );
  if (r.rows.length >= window && r.rows.every((x) => x.status === "failed" && x.code === "agentUnavailable")) {
    throw new ApiError(503, "agentUnavailable", "The AI provider is unavailable right now. Try again in a minute.", { reason: "providerFailing", retryAfterSec: 30 }, { "Retry-After": "30" });
  }
}

/** Serialises quota check + job insert across concurrent submits (all processes share the lock). */
const QUOTA_LOCK_KEY = 0x6270_7175; // "bpqu"

export async function checkQuotas(q: Queryable, config: ServerConfig, a: { userId: string; worldId: string }): Promise<void> {
  const Q = config.quotas;
  // World-creation pieces are server-run template jobs (no model call, not requested as prompts):
  // they never count against the user's / world's daily requests or per-user / per-world
  // concurrency, so creating a world from a prompt does not block the creator's first requests.
  // They still count towards the global concurrency limit (they use the same workers).
  const day = await q.query<{ user: number; world: number }>(
    `SELECT count(*) FILTER (WHERE creator_id = $1)::int AS "user", count(*) FILTER (WHERE world_id = $2)::int AS "world"
     FROM jobs WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'
       AND NOT EXISTS (SELECT 1 FROM agent_job_state s WHERE s.job_id = jobs.job_id AND s.kind IN ('world_create', 'world_piece'))`,
    [a.userId, a.worldId],
  );
  const d = day.rows[0]!;
  if (d.user >= Q.generationsPerUserPerDay) throw new QuotaError("dailyGenerationsUser", "You've reached today's limit of agent requests.", { limit: Q.generationsPerUserPerDay, used: d.user });
  if (d.world >= Q.generationsPerWorldPerDay) throw new QuotaError("dailyGenerationsWorld", "This world has reached today's limit of agent requests.", { limit: Q.generationsPerWorldPerDay, used: d.world });
  await checkActiveQuotas(q, config, a);
}

/**
 * Concurrency (per user / world / global) and daily spend caps. Also what a RETRY must pass: it
 * re-activates a finished job (one more running) and plans again (more spend), so it may not skip them.
 */
export async function checkActiveQuotas(q: Queryable, config: ServerConfig, a: { userId: string; worldId: string }): Promise<void> {
  const Q = config.quotas;
  const [mine, world, all] = await Promise.all([countActiveJobs(q, { userId: a.userId, excludeTemplateJobs: true }), countActiveJobs(q, { worldId: a.worldId, excludeTemplateJobs: true }), countActiveJobs(q, {})]);
  if (mine >= Q.jobConcurrencyPerUser) throw new QuotaError("concurrencyUser", "Your agent is already busy with other requests. Wait for one to finish.", { limit: Q.jobConcurrencyPerUser, active: mine });
  if (world >= Q.jobConcurrencyPerWorld) throw new QuotaError("concurrencyWorld", "Too many agent requests are running in this world right now.", { limit: Q.jobConcurrencyPerWorld, active: world });
  if (all >= Q.jobConcurrencyGlobal) throw new QuotaError("concurrencyGlobal", "The server is busy with agent requests. Try again shortly.", { limit: Q.jobConcurrencyGlobal, active: all });
  const [u, g] = await Promise.all([dailyUsage(q, { userId: a.userId }), dailyUsage(q, {})]);
  const spentUser = Number(u.estimatedCostMicros) / 1e6;
  const spentAll = Number(g.estimatedCostMicros) / 1e6;
  if (spentUser >= Q.dailySpendCapPerUserUsd) throw new QuotaError("dailySpendUser", "You've reached today's agent budget.", { capUsd: Q.dailySpendCapPerUserUsd, spentUsd: Math.round(spentUser * 100) / 100 });
  if (spentAll >= Q.dailySpendCapGlobalUsd) throw new QuotaError("dailySpendGlobal", "The server reached today's agent budget.", { capUsd: Q.dailySpendCapGlobalUsd });
}

/**
 * Run `fn` while holding the quota lock (the same one job inserts take), so a check made inside it
 * and the state change `fn` commits cannot interleave with concurrent submits or retries.
 */
export async function withQuotaLock<T>(db: Db, fn: (c: Queryable) => Promise<T>): Promise<T> {
  return db.tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock($1)`, [QUOTA_LOCK_KEY]);
    return fn(c);
  });
}

export interface CreateJobInput {
  jobId: string;
  creatorId: string;
  worldId: string;
  branchId: string;
  baseRevision: number;
  prompt: string;
  selection: SelectionContext;
  costCategory: CostCategory;
  provider: { name: string; model?: string };
  kind: AgentJobKind;
  groupId: string;
  options: JobOptions;
  idempotencyKey: string;
  publicLabel: string;
  plan?: Plan | null;
  planMeta?: PlanMeta | null;
  produces?: string[];
  /** Record the prompt in the creator's private thread. */
  thread?: boolean;
  deadlineSec: number;
  /** Retries allowed (protocol default 2); world-creation pieces get more, see `mayAutoRebuild`. */
  maxRetries?: number;
  /**
   * Enforce quotas atomically with the insert: a transaction-scoped advisory lock serialises
   * concurrent submits, so N parallel requests cannot all pass the concurrency / daily checks.
   */
  quotas?: ServerConfig;
}

/** Insert the protocol job + orchestration state atomically (idempotent by idempotency key). */
export async function createAgentJob(db: Db, i: CreateJobInput): Promise<{ job: JobRecord; created: boolean }> {
  return db.tx(async (c) => {
    if (i.quotas) {
      await c.query(`SELECT pg_advisory_xact_lock($1)`, [QUOTA_LOCK_KEY]);
      const dup = await c.query(`SELECT 1 FROM jobs WHERE job_id = $1`, [i.jobId]);
      if ((dup.rowCount ?? 0) === 0) await checkQuotas(c, i.quotas, { userId: i.creatorId, worldId: i.worldId });
    }
    const record = createJobRecord({
      jobId: i.jobId,
      creatorId: i.creatorId,
      worldId: i.worldId,
      branchId: i.branchId,
      baseRevision: i.baseRevision,
      prompt: i.prompt,
      selection: i.selection,
      provider: i.provider,
      costCategory: i.costCategory,
      now: Date.now(),
      ...(i.maxRetries !== undefined ? { maxRetries: i.maxRetries } : {}),
    });
    const r = await insertJob(c, { record, idempotencyKey: i.idempotencyKey, deadlineSec: i.deadlineSec });
    if (r.created) {
      await insertAgentState(c, {
        jobId: i.jobId,
        kind: i.kind,
        groupId: i.groupId,
        options: i.options,
        publicLabel: i.publicLabel,
        ...(i.plan ? { plan: i.plan } : {}),
        ...(i.planMeta ? { planMeta: i.planMeta } : {}),
        ...(i.produces ? { produces: i.produces } : {}),
      });
      if (i.thread !== false) await addThreadMessage(c, { worldId: i.worldId, branchId: i.branchId, ownerId: i.creatorId, authorKind: "user", body: i.prompt, jobId: i.jobId });
    }
    return r;
  });
}
