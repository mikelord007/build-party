/**
 * SQL for orchestrator-private state: agent_job_state (plan, checkpoints, clarification, preview,
 * result), agent_job_progress (private progress replay), the private user<->agent thread
 * (chat_messages scope private_agent), agent_memory, and the agent-aware job claim.
 */
import { randomBytes } from "node:crypto";
import { type DisplacedAvatar, type JobPlacement, type JobRecord, type JobResultBounds, jobResultBounds } from "@buildparty/protocol";
import type { Db, Queryable } from "../db/db.js";
import type { LeasedJob } from "../db/repos/jobs.js";
import type { Plan } from "./plan.js";
import type { ReferenceImageRef } from "./reference-images.js";
import type { StepOutput } from "./tools.js";

export type AgentJobKind = "prompt" | "world_create" | "world_piece";

export interface JobOptions {
  /** The user asked to confirm before it becomes real. */
  preview?: boolean;
  /** Creator's role at submission (re-checked when the job runs). */
  role?: string;
  /** World-creation piece name (world_piece jobs). */
  piece?: string;
  /** Theme words for world-creation pieces (never shown to others). */
  theme?: string;
  /** Follow-up of an earlier job (Adjust). */
  adjusts?: string | null;
  /** The user confirmed a high-cost request at submit (`confirmHighCost`); runs may fan out. */
  highCostConfirmed?: boolean;
  /** Reference image the player attached at submit (image-to-3D via generateModel referenceImage). */
  referenceImage?: ReferenceImageRef;
  /** The player's Settings switch "Detailed 3D models" (ASSET_PROVIDER=livepeer only; default off). */
  detailedModels?: boolean;
}

export interface PlanMeta {
  source: "model" | "fixture" | "template";
  provider: string;
  model: string | null;
  latencyMs: number;
  firstTokenMs: number | null;
  toolRounds: number;
  toolCalls: Array<{ name: string; ok: boolean; code?: string | undefined; ms: number }>;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; requests: number };
  requestIds: string[];
  fastPath: boolean;
  contextTokens: number;
  /**
   * Repair turns. `target` = the step the repair re-ran; `outcome`: `pending` until the re-run
   * finishes, `succeeded` when it did, `failed` for aborts and for every repair of a failed job,
   * `skipped` when the step was skipped. Older rows have neither field.
   */
  repairs: Array<{ stepId: string; code: string; action: string; reason: string; ms: number; target?: string; outcome?: "pending" | "succeeded" | "failed" | "skipped" }>;
  /** Repair turns, kept apart from the planning numbers above. */
  /** World creation: why the model plan was not used and the template ran instead (absent otherwise). */
  fallbackReason?: string;
  repairTurns?: { count: number; models: string[]; latencyMs: number; usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; requests: number } };
}

export interface StepCheckpoint {
  status: "done";
  attempt: number;
  output: StepOutput;
  argsJson: string;
  at: number;
}

export interface Checkpoint {
  steps?: Record<string, StepCheckpoint>;
  /** Overrides of step args after a repair (stepId -> argsJson). */
  args?: Record<string, string>;
  attempts?: Record<string, number>;
  repairsUsed?: number;
  /** Operation ids already submitted (stepId -> operationId). */
  ops?: Record<string, string>;
  firstVisibleMs?: number;
  /** Where each step's build lands, resolved before its worker ran (placeholder for the client). */
  placements?: Record<string, JobPlacement>;
}

export interface AgentJobState {
  jobId: string;
  kind: AgentJobKind;
  parentJobId: string | null;
  groupId: string;
  options: JobOptions;
  plan: Plan | null;
  planMeta: PlanMeta | null;
  checkpoint: Checkpoint;
  clarification: { question: string; askedAt: number; answer: string | null; answeredAt: number | null; candidates?: Array<{ id: string; label: string; position: [number, number, number] }> } | null;
  preview: { operationIds: string[]; ghostIds: string[]; rootIds: string[]; affected: Array<{ id: string; name: string }>; bounds: { min: number[]; max: number[] } | null } | null;
  /** `bounds`: world bounds of the result (P0-02 framing); absent on older rows. */
  result: { roots: string[]; inverse: unknown[]; summary: string; notes: string[]; revision: number | null; bounds?: JobResultBounds | null; displaced?: DisplacedAvatar[] } | null;
  publicLabel: string;
  waitingOn: string | null;
  resumable: boolean;
  produces: string[];
}

const COLS = `job_id AS "jobId", kind, parent_job_id AS "parentJobId", group_id AS "groupId", options, plan, plan_meta AS "planMeta",
  checkpoint, clarification, preview, result, public_label AS "publicLabel", waiting_on AS "waitingOn", resumable, produces`;

export async function insertAgentState(
  q: Queryable,
  a: { jobId: string; kind: AgentJobKind; parentJobId?: string | null; groupId: string; options: JobOptions; publicLabel: string; plan?: Plan | null; planMeta?: PlanMeta | null; produces?: string[] },
): Promise<void> {
  await q.query(
    `INSERT INTO agent_job_state (job_id, kind, parent_job_id, group_id, options, public_label, plan, plan_meta, produces)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (job_id) DO NOTHING`,
    [a.jobId, a.kind, a.parentJobId ?? null, a.groupId, JSON.stringify(a.options), a.publicLabel.slice(0, 120), a.plan ? JSON.stringify(a.plan) : null, a.planMeta ? JSON.stringify(a.planMeta) : null, a.produces ?? []],
  );
}

export async function getAgentState(q: Queryable, jobId: string): Promise<AgentJobState | null> {
  const r = await q.query<AgentJobState>(`SELECT ${COLS} FROM agent_job_state WHERE job_id = $1`, [jobId]);
  return r.rows[0] ?? null;
}

type Patch = Partial<Pick<AgentJobState, "plan" | "planMeta" | "checkpoint" | "clarification" | "preview" | "result" | "publicLabel" | "waitingOn" | "resumable" | "produces" | "options">>;

const PATCH_COLS: Record<keyof Patch, { col: string; json: boolean }> = {
  options: { col: "options", json: true },
  plan: { col: "plan", json: true },
  planMeta: { col: "plan_meta", json: true },
  checkpoint: { col: "checkpoint", json: true },
  clarification: { col: "clarification", json: true },
  preview: { col: "preview", json: true },
  result: { col: "result", json: true },
  publicLabel: { col: "public_label", json: false },
  waitingOn: { col: "waiting_on", json: false },
  resumable: { col: "resumable", json: false },
  produces: { col: "produces", json: false },
};

/**
 * Patch the state. With `fence`, the write only lands while the job's protocol fence still matches
 * (a cancelled / superseded run can never overwrite the state of its successor).
 */
export async function patchAgentState(q: Queryable, jobId: string, patch: Patch, fence?: number): Promise<boolean> {
  const sets: string[] = [];
  const vals: unknown[] = [jobId];
  for (const [k, v] of Object.entries(patch) as Array<[keyof Patch, unknown]>) {
    const c = PATCH_COLS[k];
    vals.push(c.json ? (v === null ? null : JSON.stringify(v)) : v);
    sets.push(`${c.col} = $${vals.length}`);
  }
  if (sets.length === 0) return true;
  let where = "job_id = $1";
  if (fence !== undefined) {
    vals.push(fence);
    where += ` AND (SELECT fence FROM jobs WHERE job_id = $1) = $${vals.length}`;
  }
  const r = await q.query(`UPDATE agent_job_state SET ${sets.join(", ")}, updated_at = now() WHERE ${where}`, vals);
  return (r.rowCount ?? 0) > 0;
}

/** Record one verified step (fenced). */
export async function saveStepCheckpoint(q: Queryable, jobId: string, fence: number, stepId: string, cp: StepCheckpoint): Promise<boolean> {
  const r = await q.query(
    `UPDATE agent_job_state SET checkpoint = jsonb_set(jsonb_set(checkpoint, '{steps}', COALESCE(checkpoint->'steps', '{}'::jsonb)), ARRAY['steps', $2::text], $3::jsonb), updated_at = now()
     WHERE job_id = $1 AND (SELECT fence FROM jobs WHERE job_id = $1) = $4`,
    [jobId, stepId, JSON.stringify(cp), fence],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Record one step's resolved placement (fenced; merged into the checkpoint JSON). */
export async function savePlacement(q: Queryable, jobId: string, fence: number, stepId: string, p: JobPlacement): Promise<boolean> {
  const r = await q.query(
    `UPDATE agent_job_state SET checkpoint = jsonb_set(jsonb_set(checkpoint, '{placements}', COALESCE(checkpoint->'placements', '{}'::jsonb)), ARRAY['placements', $2::text], $3::jsonb), updated_at = now()
     WHERE job_id = $1 AND (SELECT fence FROM jobs WHERE job_id = $1) = $4`,
    [jobId, stepId, JSON.stringify(p), fence],
  );
  return (r.rowCount ?? 0) > 0;
}

/** The job-level placement: union of its steps' placement boxes, positioned at the first one. */
export function jobPlacement(cp: Checkpoint | null | undefined): JobPlacement | null {
  const all = Object.values(cp?.placements ?? {});
  if (all.length === 0) return null;
  const bounds = jobResultBounds(all.map((p) => p.bounds));
  if (!bounds) return null;
  return { position: all[0]!.position, bounds, estimated: all.some((p) => p.estimated) };
}

// ---------------------------------------------------------------------------------------------
// Private progress stream
// ---------------------------------------------------------------------------------------------

export interface ProgressRow {
  id: number;
  at: Date;
  kind: string;
  payload: Record<string, unknown>;
}

export async function appendProgress(q: Queryable, jobId: string, kind: string, payload: Record<string, unknown>): Promise<ProgressRow> {
  const r = await q.query<ProgressRow>(
    `INSERT INTO agent_job_progress (job_id, kind, payload) VALUES ($1, $2, $3) RETURNING id::int AS id, at, kind, payload`,
    [jobId, kind.slice(0, 40), JSON.stringify(payload)],
  );
  return r.rows[0]!;
}

export async function listProgress(q: Queryable, jobId: string, afterId = 0, limit = 500): Promise<ProgressRow[]> {
  const r = await q.query<ProgressRow>(
    `SELECT id::int AS id, at, kind, payload FROM agent_job_progress WHERE job_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [jobId, afterId, limit],
  );
  return r.rows;
}

/** Persisted work labels of a job, oldest first (each `work` event persisted when a step's label changed). */
export async function listWorkLabels(q: Queryable, jobId: string, limit = 500): Promise<Array<{ id: number; stepId: string; label: string; at: string }>> {
  const r = await q.query<{ id: number; at: Date; payload: { stepId?: unknown; label?: unknown } }>(
    `SELECT id::int AS id, at, payload FROM agent_job_progress WHERE job_id = $1 AND kind = 'work' ORDER BY id LIMIT $2`,
    [jobId, limit],
  );
  return r.rows
    .filter((x) => typeof x.payload?.stepId === "string" && typeof x.payload?.label === "string")
    .map((x) => ({ id: x.id, stepId: x.payload.stepId as string, label: x.payload.label as string, at: x.at.toISOString() }));
}

// ---------------------------------------------------------------------------------------------
// Private thread + memory
// ---------------------------------------------------------------------------------------------

export interface ThreadMessage {
  id: string;
  authorKind: "user" | "agent" | "system";
  body: string;
  jobId: string | null;
  createdAt: Date;
}

export async function addThreadMessage(
  q: Queryable,
  a: { worldId: string; branchId: string; ownerId: string; authorKind: "user" | "agent" | "system"; body: string; jobId: string | null },
): Promise<ThreadMessage> {
  const id = `msg_${randomBytes(10).toString("hex")}`;
  const body = a.body.trim().slice(0, 4000) || "(empty)";
  const r = await q.query<ThreadMessage>(
    `INSERT INTO chat_messages (id, world_id, branch_id, scope, owner_id, author_id, author_kind, body, job_id)
     VALUES ($1, $2, $3, 'private_agent', $4, $5, $6, $7, $8)
     RETURNING id, author_kind AS "authorKind", body, job_id AS "jobId", created_at AS "createdAt"`,
    [id, a.worldId, a.branchId, a.ownerId, a.authorKind === "user" ? a.ownerId : null, a.authorKind, body, a.jobId],
  );
  return r.rows[0]!;
}

/** The caller's own private thread (never another user's). */
export async function listThread(q: Queryable, a: { worldId: string; branchId: string; ownerId: string; limit?: number; before?: Date | null }): Promise<ThreadMessage[]> {
  const r = await q.query<ThreadMessage>(
    `SELECT id, author_kind AS "authorKind", body, job_id AS "jobId", created_at AS "createdAt" FROM chat_messages
     WHERE scope = 'private_agent' AND owner_id = $1 AND world_id = $2 AND branch_id = $3 AND ($5::timestamptz IS NULL OR created_at < $5)
     ORDER BY created_at DESC, id DESC LIMIT $4`,
    [a.ownerId, a.worldId, a.branchId, a.limit ?? 50, a.before ?? null],
  );
  return r.rows.reverse();
}

export async function getMemory(q: Queryable, a: { userId: string; worldId: string; branchId: string }): Promise<string> {
  const r = await q.query<{ summary: string }>(`SELECT summary FROM agent_memory WHERE user_id = $1 AND world_id = $2 AND branch_id = $3`, [a.userId, a.worldId, a.branchId]);
  return r.rows[0]?.summary ?? "";
}

/** Append one line to the user's private per-world memory (oldest lines dropped beyond ~8 KB). */
export async function appendMemory(q: Queryable, a: { userId: string; worldId: string; branchId: string; line: string }): Promise<void> {
  const line = a.line.replace(/\s+/g, " ").trim().slice(0, 300);
  if (!line) return;
  await q.query(
    `INSERT INTO agent_memory (user_id, world_id, branch_id, summary) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, world_id, branch_id) DO UPDATE
       SET summary = right(agent_memory.summary || E'\\n' || $4, 8000), version = agent_memory.version + 1, updated_at = now()`,
    [a.userId, a.worldId, a.branchId, line],
  );
}

// ---------------------------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------------------------

/**
 * Lease the next runnable agent job: queued jobs, or planning / committing jobs marked resumable
 * (clarification answered, preview accepted). One builder's jobs in one world run one at a time
 * (their workspace is serial); different builders run independently, bounded per world. World-creation
 * pieces are the exception: they plan (model calls) concurrently and only their worker tool runs queue
 * in the shared workspace (Workspaces.runTool is serial per builder); commits rebase. Claims are
 * serialised with a transaction-scoped advisory lock so two orchestrators never break those rules.
 */
export async function claimAgentJob(db: Db, a: { workerId: string; ttlMs: number; perWorld: number }): Promise<LeasedJob | null> {
  return db.tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(7426001)`);
    const r = await c.query<{ record: JobRecord; leaseToken: string; leaseExpiresAt: Date }>(
      `UPDATE jobs SET lease_worker_id = $1, lease_token = lease_token + 1,
                       lease_expires_at = now() + ($2::bigint * interval '1 millisecond'), updated_at = now()
       WHERE job_id = (
         SELECT j.job_id FROM jobs j JOIN agent_job_state s ON s.job_id = j.job_id
         WHERE (j.lease_worker_id IS NULL OR j.lease_expires_at <= now())
           AND (j.status = 'queued' OR (j.status IN ('planning', 'committing') AND s.resumable))
           AND (s.kind = 'world_piece' OR NOT EXISTS (
             SELECT 1 FROM jobs o JOIN agent_job_state os ON os.job_id = o.job_id
             WHERE o.creator_id = j.creator_id AND o.world_id = j.world_id AND o.branch_id = j.branch_id
               AND o.job_id <> j.job_id AND o.lease_worker_id IS NOT NULL AND o.lease_expires_at > now()
               AND os.kind <> 'world_piece'))
           AND (SELECT count(*) FROM jobs w WHERE w.world_id = j.world_id AND w.lease_worker_id IS NOT NULL AND w.lease_expires_at > now()) < $3
         ORDER BY j.created_at, j.job_id
         FOR UPDATE OF j SKIP LOCKED LIMIT 1)
       RETURNING record, lease_token AS "leaseToken", lease_expires_at AS "leaseExpiresAt"`,
      [a.workerId, a.ttlMs, a.perWorld],
    );
    const row = r.rows[0];
    return row ? { job: row.record, workerId: a.workerId, leaseToken: Number(row.leaseToken), leaseExpiresAt: row.leaseExpiresAt } : null;
  });
}

/**
 * Lease state + protocol status/fence in one read (heartbeats use it to notice cancellation).
 * A lease that lapsed but is still held by this worker + token (no recovery sweep, cancel or
 * re-claim touched the row: each of those clears or replaces the holder) is renewed rather than
 * lost: a stalled event loop or a slow pool must not kill a healthy run. Recovery and this update
 * serialise on the row lock, so at most one of them wins.
 */
export async function heartbeatAgentJob(q: Queryable, a: { jobId: string; workerId: string; leaseToken: number; ttlMs: number }): Promise<{ ok: boolean; status: string | null; fence: number | null }> {
  const r = await q.query<{ status: string; fence: number; ok: boolean }>(
    `WITH hb AS (
       UPDATE jobs SET lease_expires_at = now() + ($4::bigint * interval '1 millisecond'), updated_at = now()
       WHERE job_id = $1 AND lease_worker_id = $2 AND lease_token = $3
       RETURNING job_id)
     SELECT j.status, j.fence, EXISTS (SELECT 1 FROM hb) AS ok FROM jobs j WHERE j.job_id = $1`,
    [a.jobId, a.workerId, a.leaseToken, a.ttlMs],
  );
  const row = r.rows[0];
  return row ? { ok: row.ok, status: row.status, fence: row.fence } : { ok: false, status: null, fence: null };
}

/** Last applied agent job of a user in a world (for undo and "lastJob" targets). */
export async function lastAppliedJob(q: Queryable, a: { userId: string; worldId: string; branchId: string; excludeJobId: string }): Promise<{ jobId: string; result: AgentJobState["result"] } | null> {
  const r = await q.query<{ jobId: string; result: AgentJobState["result"] }>(
    `SELECT j.job_id AS "jobId", s.result FROM jobs j JOIN agent_job_state s ON s.job_id = j.job_id
     WHERE j.creator_id = $1 AND j.world_id = $2 AND j.branch_id = $3 AND j.status = 'applied' AND j.job_id <> $4 AND s.result IS NOT NULL
       AND NOT COALESCE((s.result->>'undone')::boolean, false)
     ORDER BY j.updated_at DESC LIMIT 1`,
    [a.userId, a.worldId, a.branchId, a.excludeJobId],
  );
  return r.rows[0] ?? null;
}

/**
 * Is any unfinished job in this world going to produce `tag`? A world-creation piece waiting in
 * preview counts: its dependants wait for the Apply (until their deadline) instead of failing with
 * `dependencyMissing` five seconds later.
 */
export async function tagInProduction(q: Queryable, a: { worldId: string; branchId: string; tag: string; excludeJobId: string }): Promise<boolean> {
  const r = await q.query(
    `SELECT 1 FROM jobs j JOIN agent_job_state s ON s.job_id = j.job_id
     WHERE j.world_id = $1 AND j.branch_id = $2 AND j.job_id <> $4
       AND (j.status IN ('queued', 'planning', 'generating', 'validating', 'committing') OR (j.status = 'preview' AND s.kind = 'world_piece'))
       AND ($3 = ANY(s.produces) OR s.plan IS NULL)
     LIMIT 1`,
    [a.worldId, a.branchId, a.tag, a.excludeJobId],
  );
  return (r.rowCount ?? 0) > 0;
}
