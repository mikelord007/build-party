/**
 * Job submission: quotas (rate, concurrency, daily generations and spend), prompt normalisation,
 * the frozen selection exactly as submitted, idempotency, and the immediate response.
 */
import { createJobRecord, type CostCategory, type JobRecord, type SelectionContext } from "@buildparty/protocol";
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

export async function checkQuotas(q: Queryable, config: ServerConfig, a: { userId: string; worldId: string }): Promise<void> {
  const Q = config.quotas;
  const day = await q.query<{ user: number; world: number }>(
    `SELECT count(*) FILTER (WHERE creator_id = $1)::int AS "user", count(*) FILTER (WHERE world_id = $2)::int AS "world"
     FROM jobs WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`,
    [a.userId, a.worldId],
  );
  const d = day.rows[0]!;
  if (d.user >= Q.generationsPerUserPerDay) throw new QuotaError("dailyGenerationsUser", "You've reached today's limit of agent requests.", { limit: Q.generationsPerUserPerDay, used: d.user });
  if (d.world >= Q.generationsPerWorldPerDay) throw new QuotaError("dailyGenerationsWorld", "This world has reached today's limit of agent requests.", { limit: Q.generationsPerWorldPerDay, used: d.world });
  const [mine, world, all] = await Promise.all([countActiveJobs(q, { userId: a.userId }), countActiveJobs(q, { worldId: a.worldId }), countActiveJobs(q, {})]);
  if (mine >= Q.jobConcurrencyPerUser) throw new QuotaError("concurrencyUser", "Your agent is already busy with other requests. Wait for one to finish.", { limit: Q.jobConcurrencyPerUser, active: mine });
  if (world >= Q.jobConcurrencyPerWorld) throw new QuotaError("concurrencyWorld", "Too many agent requests are running in this world right now.", { limit: Q.jobConcurrencyPerWorld, active: world });
  if (all >= Q.jobConcurrencyGlobal) throw new QuotaError("concurrencyGlobal", "The server is busy with agent requests. Try again shortly.", { limit: Q.jobConcurrencyGlobal, active: all });
  const [u, g] = await Promise.all([dailyUsage(q, { userId: a.userId }), dailyUsage(q, {})]);
  const spentUser = Number(u.estimatedCostMicros) / 1e6;
  const spentAll = Number(g.estimatedCostMicros) / 1e6;
  if (spentUser >= Q.dailySpendCapPerUserUsd) throw new QuotaError("dailySpendUser", "You've reached today's agent budget.", { capUsd: Q.dailySpendCapPerUserUsd, spentUsd: Math.round(spentUser * 100) / 100 });
  if (spentAll >= Q.dailySpendCapGlobalUsd) throw new QuotaError("dailySpendGlobal", "The server reached today's agent budget.", { capUsd: Q.dailySpendCapGlobalUsd });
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
}

/** Insert the protocol job + orchestration state atomically (idempotent by idempotency key). */
export async function createAgentJob(db: Db, i: CreateJobInput): Promise<{ job: JobRecord; created: boolean }> {
  return db.tx(async (c) => {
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
