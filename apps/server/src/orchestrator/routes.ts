/**
 * Agent REST routes (all under /api, session required):
 *
 *   POST /worlds/:worldId/jobs                      submit a prompt (role: prompt)          -> 202 { job, provider }
 *   GET  /worlds/:worldId/jobs[?mine=1&limit=]      list (own jobs full, others prompt-free)
 *   GET  /worlds/:worldId/jobs/:jobId               detail (own: full; others: public view)
 *   GET  /worlds/:worldId/jobs/:jobId/events[?after=]  own progress replay (JSON, or SSE with Accept: text/event-stream;
 *                                                    SSE resumes after the `Last-Event-ID` header when it is larger than ?after)
 *   POST /worlds/:worldId/jobs/:jobId/cancel        { reason? }
 *   POST /worlds/:worldId/jobs/:jobId/retry         { confirmHighCost? }
 *   POST /worlds/:worldId/jobs/:jobId/decision      { decision: "apply"|"adjust"|"cancel", prompt? }  (preview)
 *   POST /worlds/:worldId/jobs/:jobId/answer        { answer }  (clarification)
 *   GET  /worlds/:worldId/agent/thread[?branchId=&limit=]  the caller's private thread
 *   GET  /worlds/:worldId/agent/usage               the caller's usage today + quotas
 */
import { createId, Id, type JobRecord, JobSubmitRequest } from "@buildparty/protocol";
import express, { type Request, type Response, Router } from "express";
import { z } from "zod";
import { auth, requireAuth } from "../auth/session.js";
import type { AppContext } from "../context.js";
import { applyJobEvent, getJob, listJobEvents } from "../db/repos/jobs.js";
import { dailyUsage } from "../db/repos/usage.js";
import { getBranch } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import { createRateLimiter, rateLimit } from "../http/rate-limit.js";
import { RAW_IMAGE_BODY_TYPES } from "../http/security.js";
import { authorize, worldAccess } from "../worlds/authorize.js";
import type { AgentOrchestrator, HubEvent } from "./orchestrator.js";
import { checkReferenceImage, recordReferenceImage, REFERENCE_IMAGE_MAX_BYTES, referenceBlobKind, type ReferenceImageRef, resolveReferenceImage } from "./reference-images.js";
import { addThreadMessage, type AgentJobState, getAgentState, jobPlacement, listProgress, listThread, listWorkLabels, patchAgentState } from "./store.js";
import { checkActiveQuotas, checkAgentAvailable, checkQuotas, createAgentJob, estimateCost, estimateJobCost, normalisePrompt, requireHighCostConfirmation, withQuotaLock } from "./submit.js";

const CancelBody = z.strictObject({ reason: z.string().max(200).optional() });
const DecisionBody = z.strictObject({ decision: z.enum(["apply", "adjust", "cancel"]), prompt: z.string().trim().min(1).max(2000).optional() });
const AnswerBody = z.strictObject({ answer: z.string().trim().min(1).max(2000) });
const ListQuery = z.strictObject({ mine: z.enum(["0", "1"]).optional(), limit: z.coerce.number().int().min(1).max(100).optional(), branchId: Id.optional() });

/** Alternatives set a job's `requestAlternatives` step started, if any. */
export function alternativesSetOf(st: AgentJobState | null): string | null {
  for (const c of Object.values(st?.checkpoint?.steps ?? {})) {
    const chk = c.output.check;
    const id = chk?.test === "alternatives" && chk.reason === "started" ? chk.metrics["setId"] : undefined;
    if (typeof id === "string") return id;
  }
  return null;
}

/** Current status of alternatives sets by id (absent ids: unknown). */
export async function alternativeSetStatuses(db: AppContext["db"], ids: string[]): Promise<Map<string, string>> {
  const want = [...new Set(ids)];
  if (want.length === 0) return new Map();
  const r = await db.query<{ id: string; status: string }>(`SELECT id, status FROM alternative_sets WHERE id = ANY($1)`, [want]).catch(() => ({ rows: [] as Array<{ id: string; status: string }> }));
  return new Map(r.rows.map((x) => [x.id, x.status]));
}

/**
 * Additive choice state (review P1-14): a job that applied its build but still has an open set of
 * alternatives is `awaitingChoice` until one is chosen or the set is discarded / failed. `status`
 * stays "applied" (old parsers keep working).
 */
function choiceView(job: JobRecord, st: AgentJobState | null, sets?: ReadonlyMap<string, string>) {
  const setId = alternativesSetOf(st);
  if (!setId) return { awaitingChoice: false, alternatives: null };
  const status = sets?.get(setId) ?? null;
  const open = status === null ? true : status === "running" || status === "ready";
  return { awaitingChoice: job.status === "applied" && open, alternatives: { setId, status } };
}

/** What anyone in the world may see about a job: never the prompt, selection or model-written text. */
export function publicJobView(job: JobRecord, st: AgentJobState | null, sets?: ReadonlyMap<string, string>) {
  return {
    // The set id is the creator's business (sets are creator-only); everyone may see the state.
    awaitingChoice: choiceView(job, st, sets).awaitingChoice,
    jobId: job.jobId,
    creatorId: job.creatorId,
    worldId: job.worldId,
    branchId: job.branchId,
    status: job.status,
    progress: job.progress,
    label: st?.publicLabel ?? "Agent is working",
    provider: job.provider,
    costCategory: job.costCategory,
    operationIds: job.operationIds,
    appliedRevision: job.appliedRevision ?? null,
    timings: job.timings,
    /** Where the build lands, known before the worker runs (null until a step resolved it). */
    placement: jobPlacement(st?.checkpoint),
  };
}

/** The creator's own view: everything except hidden reasoning (which is never stored). */
export function ownJobView(job: JobRecord, st: AgentJobState | null, sets?: ReadonlyMap<string, string>) {
  const meta = st?.planMeta ?? null;
  return {
    ...publicJobView(job, st, sets),
    alternatives: choiceView(job, st, sets).alternatives,
    prompt: job.prompt,
    selection: job.selection,
    baseRevision: job.baseRevision,
    steps: job.steps,
    error: job.error ?? null,
    retryCount: job.retryCount,
    maxRetries: job.maxRetries,
    fence: job.fence,
    groupId: st?.groupId ?? null,
    kind: st?.kind ?? "prompt",
    referenceImage: st?.options.referenceImage ? { hash: st.options.referenceImage.hash, mime: st.options.referenceImage.mime, width: st.options.referenceImage.width, height: st.options.referenceImage.height } : null,
    waitingOn: st?.waitingOn ?? null,
    plan: st?.plan
      ? {
          reply: st.plan.reply,
          intent: st.plan.intent,
          costCategory: st.plan.costCategory,
          produces: st.plan.produces,
          successConditions: st.plan.successConditions,
          steps: st.plan.steps.map((s) => ({ id: s.id, tool: s.tool, label: s.label, dependsOn: s.dependsOn, waitFor: s.waitFor })),
        }
      : null,
    clarification: st?.clarification ? { question: st.clarification.question, answer: st.clarification.answer, candidates: st.clarification.candidates ?? [] } : null,
    preview: st?.preview ?? null,
    result: st?.result ? { roots: st.result.roots, notes: st.result.notes, summary: st.result.summary, revision: st.result.revision, firstVisibleMs: (st.result as unknown as { firstVisibleMs?: number }).firstVisibleMs ?? null, bounds: st.result.bounds ?? null, displaced: st.result.displaced ?? [] } : null,
    planner: meta
      ? { source: meta.source, provider: meta.provider, model: meta.model, latencyMs: meta.latencyMs, firstTokenMs: meta.firstTokenMs, toolRounds: meta.toolRounds, toolCalls: meta.toolCalls.length, usage: meta.usage, fastPath: meta.fastPath, contextTokens: meta.contextTokens, repairs: meta.repairs, repairTurns: meta.repairTurns ?? null, fallbackReason: meta.fallbackReason ?? null }
      : null,
  };
}

export function agentRoutes(ctx: AppContext, orc: AgentOrchestrator): Router {
  const r = Router();
  const db = ctx.db;
  const Q = ctx.config.quotas;

  const loadOwnJob = async (req: Request) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const jobId = String(req.params.jobId ?? "");
    const job = Id.safeParse(jobId).success ? await getJob(db, jobId) : null;
    if (!job || job.worldId !== world.id || job.creatorId !== a.user.id) throw new ApiError(404, "notFound", "That job does not exist.");
    const st = await getAgentState(db, jobId);
    return { job, st, user: a.user, world, role: worldAccess(req).role };
  };

  // Reference image for image-to-3D: raw PNG/JPEG/WebP body (type by magic bytes), <= 4 MiB, stored
  // content-addressed on the world disk. Same permission as a job submit; its own per-user limit.
  const uploadLimiter = createRateLimiter({ capacity: 20, refillPerSec: 20 / 3600 });
  r.post(
    "/worlds/:worldId/branches/:branchId/reference-images",
    requireAuth,
    authorize(db, "prompt"),
    rateLimit(uploadLimiter, (req) => [req.auth ? `refimg:${req.auth.user.id}` : null]),
    express.raw({ type: [...RAW_IMAGE_BODY_TYPES], limit: REFERENCE_IMAGE_MAX_BYTES }),
    async (req, res) => {
      const a = auth(req);
      const { world } = worldAccess(req);
      const branchId = String(req.params.branchId ?? "");
      if (!Id.safeParse(branchId).success || !(await getBranch(db, world.id, branchId))) throw new ApiError(404, "notFound", "This branch does not exist.");
      if (!Buffer.isBuffer(req.body)) throw new ApiError(415, "unsupportedMediaType", "Send the image as the raw request body with Content-Type image/png, image/jpeg or image/webp.");
      const bytes = new Uint8Array(req.body.buffer, req.body.byteOffset, req.body.byteLength);
      const img = checkReferenceImage(bytes, req.get("content-type"));
      const services = ctx.services;
      if (!services) throw new ApiError(503, "agentUnavailable", "World storage is not available on this server.");
      const blobKind = referenceBlobKind(img.mime);
      const put = await services.storage.open(world.storageDiskId).putBlob(blobKind, bytes, blobKind === "preview" ? { mime: img.mime } : {});
      const ref: ReferenceImageRef = { hash: put.hash, mime: img.mime, blobKind, bytes: bytes.byteLength, width: img.width, height: img.height };
      await recordReferenceImage(db, { ...ref, worldId: world.id, branchId, userId: a.user.id });
      res.status(201).json({ hash: ref.hash, mime: ref.mime, bytes: ref.bytes, width: ref.width, height: ref.height });
    },
  );

  r.post("/worlds/:worldId/jobs", requireAuth, authorize(db, "prompt"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    // `referenceImage` (JobSubmitRequest.referenceImage): a hash the caller uploaded to this world's
    // reference-images route; resolved (and refused with unknownReferenceImage) here, not by the schema.
    // `detailedModels`: the player's "Detailed 3D models" Settings switch (boolean only; it can only
    // narrow what the server allows: caps, model and sign-in stay server-side).
    const { referenceImage: rawRef, detailedModels: rawDetailed, ...rest } = (req.body ?? {}) as Record<string, unknown>;
    if (rawDetailed !== undefined && typeof rawDetailed !== "boolean") throw new ApiError(400, "invalidRequest", "detailedModels must be true or false.");
    const body = JobSubmitRequest.parse({ ...rest, worldId: rest.worldId ?? world.id });
    if (body.worldId !== world.id) throw new ApiError(400, "invalidRequest", "worldId does not match the URL.");
    const referenceImage = rawRef === undefined || rawRef === null ? null : await resolveReferenceImage(db, { worldId: world.id, userId: a.user.id, hash: rawRef });
    const branch = await getBranch(db, world.id, body.branchId);
    if (!branch) throw new ApiError(404, "notFound", "This branch does not exist.");
    if (body.baseRevision > branch.headRevision) throw new ApiError(400, "invalidRequest", "baseRevision is ahead of the branch head.");
    if (body.costHint === "expensive" && !["owner", "builder"].includes(role)) throw new ApiError(403, "forbidden", "Your role cannot run expensive generations.");
    const err = orc.aiError;
    if (err) throw new ApiError(503, "agentUnavailable", "The AI provider is not configured on this server.", { reason: "providerNotConfigured", provider: err.provider });
    const existing = await getJob(db, body.jobId);
    if (existing) {
      if (existing.creatorId !== a.user.id) throw new ApiError(409, "conflict", "That job id is already taken.");
      res.status(200).json({ job: ownJobView(existing, await getAgentState(db, existing.jobId)), duplicate: true, provider: existing.provider });
      return;
    }
    const prompt = normalisePrompt(body.prompt);
    await checkAgentAvailable(db);
    requireHighCostConfirmation(estimateJobCost(ctx.config, { prompt, costCategory: estimateCost(prompt, body.costHint) }), body.confirmHighCost);
    await checkQuotas(db, ctx.config, { userId: a.user.id, worldId: world.id });
    let created;
    try {
      created = await createAgentJob(db, {
        jobId: body.jobId,
        creatorId: a.user.id,
        worldId: world.id,
        branchId: body.branchId,
        baseRevision: body.baseRevision,
        prompt,
        selection: body.selection,
        costCategory: estimateCost(prompt, body.costHint),
        provider: orc.providerLabel,
        kind: "prompt",
        groupId: body.groupId ?? `grp_${body.jobId}`.slice(0, 64),
        options: { ...(body.preview ? { preview: true } : {}), ...(body.confirmHighCost ? { highCostConfirmed: true } : {}), ...(referenceImage ? { referenceImage } : {}), ...(rawDetailed === true ? { detailedModels: true } : {}), role },
        idempotencyKey: body.jobId,
        publicLabel: "Agent is thinking",
        deadlineSec: Q.jobDeadlineSec,
        quotas: ctx.config,
      });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(409, "conflict", "That job id is already taken.");
    }
    const st = await getAgentState(db, created.job.jobId);
    orc.pushStatus(created.job, st?.publicLabel ?? "Agent is thinking");
    orc.kick();
    res.status(created.created ? 202 : 200).json({ job: ownJobView(created.job, st), duplicate: !created.created, provider: created.job.provider });
  });

  r.get("/worlds/:worldId/jobs", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const q = ListQuery.parse(req.query);
    const rows = await db.query<{ record: JobRecord }>(
      `SELECT record FROM jobs WHERE world_id = $1 AND ($2::text IS NULL OR branch_id = $2) AND ($3::text IS NULL OR creator_id = $3) ORDER BY created_at DESC LIMIT $4`,
      [world.id, q.branchId ?? null, q.mine === "1" ? a.user.id : null, q.limit ?? 30],
    );
    const ids = rows.rows.map((x) => x.record.jobId);
    const states = new Map<string, AgentJobState>();
    for (const id of ids) {
      const s = await getAgentState(db, id);
      if (s) states.set(id, s);
    }
    const sets = await alternativeSetStatuses(db, [...states.values()].map((x) => alternativesSetOf(x)).filter((x): x is string => !!x));
    res.json({ jobs: rows.rows.map(({ record }) => (record.creatorId === a.user.id ? ownJobView(record, states.get(record.jobId) ?? null, sets) : publicJobView(record, states.get(record.jobId) ?? null, sets))) });
  });

  r.get("/worlds/:worldId/jobs/:jobId", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const jobId = String(req.params.jobId);
    const job = Id.safeParse(jobId).success ? await getJob(db, jobId) : null;
    if (!job || job.worldId !== world.id) throw new ApiError(404, "notFound", "That job does not exist.");
    const st = await getAgentState(db, jobId);
    const setId = alternativesSetOf(st);
    const sets = await alternativeSetStatuses(db, setId ? [setId] : []);
    if (job.creatorId !== a.user.id) {
      res.json({ job: publicJobView(job, st, sets) });
      return;
    }
    // Work step labels survive a refresh: persisted when a step's label changes.
    const workLabels = (await listWorkLabels(db, jobId)).map(({ stepId, label, at }) => ({ stepId, label, at }));
    res.json({ job: { ...ownJobView(job, st, sets), workLabels } });
  });

  r.get("/worlds/:worldId/jobs/:jobId/events", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { job } = await loadOwnJob(req);
    const sse = String(req.headers.accept ?? "").includes("text/event-stream");
    const lastEventId = sse ? Number(String(req.headers["last-event-id"] ?? "").trim()) : NaN;
    const after = Math.max(Number(req.query.after ?? 0) || 0, Number.isInteger(lastEventId) && lastEventId > 0 ? lastEventId : 0);
    if (sse) {
      await streamEvents(req, res, orc, job, () => listProgress(db, job.jobId, after));
      return;
    }
    const progress = await listProgress(db, job.jobId, after);
    const transitions = await listJobEvents(db, job.jobId);
    res.json({ jobId: job.jobId, events: progress.map((p) => ({ id: p.id, at: p.at.toISOString(), kind: p.kind, payload: p.payload })), transitions: transitions.map((t) => ({ type: t.type, status: t.status, fence: t.fence })) });
  });

  r.post("/worlds/:worldId/jobs/:jobId/cancel", requireAuth, authorize(db, "prompt"), async (req, res) => {
    const { job, st, role } = await loadOwnJob(req);
    const body = CancelBody.parse(req.body ?? {});
    if (job.status === "preview" && st?.preview) await orc.discardGhosts(job, st, st.preview, role);
    const r2 = await applyJobEvent(db, { jobId: job.jobId, event: { type: "cancel", ...(body.reason ? { reason: body.reason } : {}) } });
    if (!r2.ok) throw new ApiError(409, "conflict", `This job cannot be cancelled now (${job.status}).`, { status: job.status, reason: r2.error.code });
    orc.onCancelled(job.jobId);
    await patchAgentState(db, job.jobId, { waitingOn: null, resumable: false });
    await addThreadMessage(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "system", body: "Cancelled.", jobId: job.jobId });
    orc.pushStatus(r2.job, st?.publicLabel ?? "Cancelled");
    await orc.publish(r2.job, "status", { status: r2.job.status, fence: r2.job.fence });
    res.json({ job: ownJobView(r2.job, await getAgentState(db, job.jobId)) });
  });

  r.post("/worlds/:worldId/jobs/:jobId/retry", requireAuth, authorize(db, "prompt"), async (req, res) => {
    const { job, st } = await loadOwnJob(req);
    if (job.status !== "failed" && job.status !== "conflict") throw new ApiError(409, "conflict", `Only failed or conflicted jobs can be retried (this one is ${job.status}).`);
    const fromConflict = job.status === "conflict";
    // A retry makes the job active again and plans again: same concurrency / spend caps as a submit,
    // checked under the quota lock so concurrent submits and retries cannot overshoot them.
    const r2 = await withQuotaLock(db, async (c) => {
      await checkActiveQuotas(c, ctx.config, { userId: job.creatorId, worldId: job.worldId });
      return applyJobEvent(db, { jobId: job.jobId, event: { type: "retry" } });
    });
    if (!r2.ok) throw new ApiError(409, "conflict", "This job cannot be retried.", { reason: r2.error.code });
    // A conflict retry rebuilds against the latest world; other retries resume from the checkpoint.
    // `{ confirmHighCost: true }` confirms a plan that stopped with highCostConfirmationRequired.
    const confirm = (req.body as { confirmHighCost?: unknown } | undefined)?.confirmHighCost === true;
    await patchAgentState(db, job.jobId, { ...(fromConflict ? { checkpoint: {} } : {}), ...(confirm && st ? { options: { ...st.options, highCostConfirmed: true } } : {}), preview: null, waitingOn: null, resumable: false });
    orc.pushStatus(r2.job, st?.publicLabel ?? "Agent is working");
    orc.kick();
    res.json({ job: ownJobView(r2.job, await getAgentState(db, job.jobId)) });
  });

  r.post("/worlds/:worldId/jobs/:jobId/answer", requireAuth, authorize(db, "prompt"), async (req, res) => {
    const { job, st } = await loadOwnJob(req);
    const body = AnswerBody.parse(req.body ?? {});
    if (job.status !== "planning" || st?.waitingOn !== "clarification" || !st.clarification) throw new ApiError(409, "conflict", "This job is not waiting for an answer.");
    const answer = normalisePrompt(body.answer);
    await patchAgentState(db, job.jobId, { clarification: { ...st.clarification, answer, answeredAt: Date.now() }, waitingOn: null, resumable: true, publicLabel: "Agent is thinking" });
    await addThreadMessage(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "user", body: answer, jobId: job.jobId });
    orc.kick();
    res.json({ job: ownJobView(job, await getAgentState(db, job.jobId)) });
  });

  r.post("/worlds/:worldId/jobs/:jobId/decision", requireAuth, authorize(db, "prompt"), async (req, res) => {
    const { job, st, role, user } = await loadOwnJob(req);
    const body = DecisionBody.parse(req.body ?? {});
    if (job.status !== "preview" || !st) throw new ApiError(409, "conflict", `This job is not waiting for a decision (${job.status}).`);
    if (body.decision === "apply") {
      const r2 = await applyJobEvent(db, { jobId: job.jobId, event: { type: "accept" } });
      if (!r2.ok) throw new ApiError(409, "conflict", "The preview can no longer be applied.", { reason: r2.error.code });
      await patchAgentState(db, job.jobId, { waitingOn: null, resumable: true });
      orc.pushStatus(r2.job, st.publicLabel);
      orc.kick();
      res.json({ job: ownJobView(r2.job, await getAgentState(db, job.jobId)) });
      return;
    }
    if (st.preview) await orc.discardGhosts(job, st, st.preview, role);
    const r2 = await applyJobEvent(db, { jobId: job.jobId, event: { type: "cancel", reason: body.decision === "adjust" ? "adjusted" : "preview cancelled" } });
    if (!r2.ok) throw new ApiError(409, "conflict", "The preview can no longer be cancelled.", { reason: r2.error.code });
    await patchAgentState(db, job.jobId, { waitingOn: null, resumable: false });
    orc.pushStatus(r2.job, st.publicLabel);
    let followUp = null;
    if (body.decision === "adjust") {
      if (!body.prompt) throw new ApiError(400, "invalidRequest", "Adjust needs a prompt describing the change.");
      await checkQuotas(db, ctx.config, { userId: user.id, worldId: job.worldId });
      const branch = await getBranch(db, job.worldId, job.branchId);
      const jobId = createId("job");
      const created = await createAgentJob(db, {
        jobId,
        creatorId: user.id,
        worldId: job.worldId,
        branchId: job.branchId,
        baseRevision: branch?.headRevision ?? job.baseRevision,
        prompt: normalisePrompt(body.prompt),
        selection: job.selection,
        costCategory: job.costCategory,
        provider: orc.providerLabel,
        kind: "prompt",
        groupId: st.groupId,
        // A new prompt needs its own high-cost confirmation (the plan-time gate asks for it again).
        options: { ...st.options, highCostConfirmed: false, adjusts: job.jobId },
        idempotencyKey: `adjust-${job.jobId}`,
        publicLabel: "Agent is thinking",
        deadlineSec: Q.jobDeadlineSec,
        quotas: ctx.config,
      });
      followUp = ownJobView(created.job, await getAgentState(db, jobId));
      orc.kick();
    }
    res.json({ job: ownJobView(r2.job, await getAgentState(db, job.jobId)), followUp });
  });

  r.get("/worlds/:worldId/agent/thread", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" && Id.safeParse(req.query.branchId).success ? req.query.branchId : world.defaultBranchId;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const msgs = await listThread(db, { worldId: world.id, branchId, ownerId: a.user.id, limit });
    res.json({ worldId: world.id, branchId, scope: "private_agent", messages: msgs.map((m) => ({ id: m.id, author: m.authorKind, body: m.body, jobId: m.jobId, createdAt: m.createdAt.toISOString() })) });
  });

  r.get("/worlds/:worldId/agent/usage", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const u = await dailyUsage(db, { userId: a.user.id });
    res.json({
      provider: orc.providerLabel,
      // Settings switch "Detailed 3D models (<model>)": null when this server has no such option.
      detailedModels: await orc.detailedModels(a.user.id),
      today: { jobsBilled: Number(u.jobs), inputTokens: Number(u.inputTokens), outputTokens: Number(u.outputTokens), estimatedCostUsd: Number(u.estimatedCostMicros) / 1e6 },
      quotas: Q,
    });
  });

  return r;
}

/**
 * SSE: subscribe to live events FIRST, then replay the persisted backlog, then flush what arrived in
 * between, deduplicated by id. Persisted events carry `id:` (so the browser's EventSource sends
 * `Last-Event-ID` on reconnect and resumes exactly after it); live-only events (work fractions, tool
 * names) have no id and are not replayed.
 */
async function streamEvents(req: Request, res: Response, orc: AgentOrchestrator, job: JobRecord, loadBacklog: () => Promise<Array<{ id: number; at: Date; kind: string; payload: Record<string, unknown> }>>): Promise<void> {
  const pending: HubEvent[] = [];
  let live = false;
  let lastId = 0;
  let closed = false;
  const send = (e: { id: number; at: string; kind: string; payload: Record<string, unknown> }) => {
    if (closed) return;
    if (e.id > 0) {
      if (e.id <= lastId) return; // already replayed
      lastId = e.id;
    }
    res.write(`${e.id > 0 ? `id: ${e.id}\n` : ""}event: ${e.kind}\ndata: ${JSON.stringify({ jobId: job.jobId, ...e })}\n\n`);
  };
  const onEvent = (e: HubEvent) => {
    if (e.jobId !== job.jobId) return;
    if (live) send(e);
    else pending.push(e);
  };
  orc.hub.on("event", onEvent);
  let ping: ReturnType<typeof setInterval> | null = null;
  req.on("close", () => {
    closed = true;
    if (ping) clearInterval(ping);
    orc.hub.off("event", onEvent);
  });
  let backlog: Awaited<ReturnType<typeof loadBacklog>>;
  try {
    backlog = await loadBacklog();
  } catch (err) {
    orc.hub.off("event", onEvent);
    throw err;
  }
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  ping.unref();
  if (closed) clearInterval(ping);
  for (const p of backlog) send({ id: p.id, at: p.at.toISOString(), kind: p.kind, payload: p.payload });
  live = true;
  for (const e of pending.splice(0)) send(e);
}
