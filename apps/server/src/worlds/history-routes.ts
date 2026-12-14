import { type AttributedProposal, createId, Id, type RevisionManifest, type WorldState } from "@buildparty/protocol";
import { Router } from "express";
import { z } from "zod";
import { auth, requireAuth } from "../auth/session.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import type { AppContext } from "../context.js";
import { getBranch } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { WorldServices } from "../services.js";
import { loadWorldState } from "../world/codec.js";
import { restoreChanges } from "../world/restore.js";
import { authorize, worldAccess } from "./authorize.js";
import { behindBranching } from "../branching/behind.js";
import { getAgentState } from "../orchestrator/store.js";

const HistoryQuery = z.strictObject({
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const RestoreRequest = z.strictObject({ operationId: Id.optional() });

interface RevisionRow {
  number: number;
  id: string;
  manifestHash: string;
  label: string;
  authorId: string | null;
  authorName: string | null;
  authorColour: string | null;
  thumbnailHash: string | null;
  createdAt: Date;
  operationIds: string[];
  via: "agent" | "human";
}

const REVISION_COLS = `r.number, r.id, r.manifest_hash AS "manifestHash", r.label, r.author_id AS "authorId", u.display_name AS "authorName",
  u.avatar_colour AS "authorColour", r.thumbnail_hash AS "thumbnailHash", r.created_at AS "createdAt", r.operation_ids AS "operationIds",
  COALESCE((SELECT CASE WHEN bool_or(o.result->'operation'->'actor'->>'via' = 'agent') THEN 'agent' END FROM operations o
            WHERE o.world_id = r.world_id AND o.branch_id = r.branch_id AND o.revision_number = r.number), 'human') AS via`;

function revisionDto(r: RevisionRow, worldId: string, branchId: string) {
  return {
    revision: r.number,
    revisionId: r.id,
    manifestHash: r.manifestHash,
    label: r.label,
    author: r.authorId ? { userId: r.authorId, displayName: r.authorName ?? "Someone", colour: r.authorColour, via: r.via } : null,
    // Additive: also at the top level so author-less revisions (system) still say how they were made.
    via: r.via,
    // --- branching: revision thumbnails (uploaded or rendered) are served by the branching routes.
    thumbnail: r.thumbnailHash ? { hash: r.thumbnailHash, url: `/api/worlds/${worldId}/branches/${branchId}/revisions/${r.number}/thumbnail` } : null,
    operationIds: r.operationIds,
    createdAt: r.createdAt.toISOString(),
  };
}

function services(ctx: AppContext): WorldServices {
  if (!ctx.services) throw new ApiError(404, "revisionNotFound", "This server keeps no world history (API-only mode).");
  return ctx.services;
}

/** Read one revision of a branch (manifest hash verified against the database), without opening it for edits. */
export async function readRevisionState(
  ctx: AppContext,
  worldId: string,
  diskId: string,
  branchId: string,
  revision: number,
): Promise<{ row: RevisionRow; state: WorldState; manifest: RevisionManifest }> {
  const s = services(ctx);
  const r = await ctx.db.query<RevisionRow>(
    `SELECT ${REVISION_COLS} FROM revisions r LEFT JOIN users u ON u.id = r.author_id WHERE r.world_id = $1 AND r.branch_id = $2 AND r.number = $3`,
    [worldId, branchId, revision],
  );
  const row = r.rows[0];
  if (!row) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
  const disk = s.storage.open(diskId);
  const { manifest, manifestHash } = await disk.readRevision(row.id);
  if (manifestHash !== row.manifestHash) throw new ApiError(500, "integrityError", "The stored version does not match its recorded hash.");
  const { state } = await loadWorldState(disk, manifest);
  return { row, state, manifest };
}

/**
 * History, read-only revision snapshots, restore-as-new-revision and the "Behind the world" panel.
 *
 *   GET  /api/worlds/:worldId/branches/:branchId/revisions[?before=&limit=]
 *   GET  /api/worlds/:worldId/branches/:branchId/revisions/:revision
 *   POST /api/worlds/:worldId/branches/:branchId/revisions/:revision/restore  { operationId? }   owner only (403 restoreOwnerOnly)
 *   GET  /api/worlds/:worldId/behind[?branchId=]
 */
const ACTIVE_JOB = new Set(["queued", "planning", "generating", "validating", "preview", "committing"]);

/**
 * Real data for "Behind the world" (additive fields of GET /behind): storage mode label (local dev
 * mode is never presented as Archil), branch + world ancestry, recent checkpoints / saves, and the
 * branch's active and recent agent jobs with their sandboxes and the content hashes they produced.
 * Sandbox provider ids are shown for the caller's own sandboxes only (owners see all).
 */
async function behindExtras(ctx: AppContext, world: Parameters<typeof behindBranching>[1], branchId: string, userId: string, role: string) {
  const db = ctx.db;
  const provider = ctx.services?.storage.provider ?? null;
  const storage = {
    provider,
    mode: provider === "archil" ? ("archil" as const) : provider === "local" ? ("local" as const) : ("none" as const),
    modeLabel: provider === "archil" ? "Archil cloud disk" : provider === "local" ? "Saved on this server's disk (local dev mode)" : "No world storage (API-only mode)",
  };
  // Branch ancestry inside the world: this branch, the branch it was cut from, ... (exact revisions).
  const branchAncestry: Array<{ branchId: string; name: string; sourceBranchId: string | null; sourceRevision: number | null; sourceCheckpointId: string | null; headRevision: number; createdAt: string }> = [];
  let cur: string | null = branchId;
  for (let i = 0; cur && i < 16; i++) {
    const r: { rows: Array<{ id: string; name: string; src: string | null; rev: number | null; cp: string | null; head: number; at: Date }> } = await db.query(
      `SELECT id, name, source_branch_id AS src, source_revision AS rev, source_checkpoint_id AS cp, head_revision AS head, created_at AS at FROM world_branches WHERE world_id = $1 AND id = $2`,
      [world.id, cur],
    );
    const b = r.rows[0];
    if (!b) break;
    branchAncestry.push({ branchId: b.id, name: b.name, sourceBranchId: b.src, sourceRevision: b.rev, sourceCheckpointId: b.cp, headRevision: b.head, createdAt: b.at.toISOString() });
    if (b.src === b.id || branchAncestry.some((x) => x.branchId === b.src)) break;
    cur = b.src;
  }
  const branching = await behindBranching(ctx, world, branchId, userId);

  // Agent jobs on this branch: every active one plus the 10 most recent finished ones.
  const jobs = await db.query<{ record: { jobId: string; creatorId: string; status: string; progress: number; costCategory: string; provider: unknown; appliedRevision?: number | null; operationIds?: string[]; timings: Record<string, number | null>; steps: Array<{ key: string; label: string; status: string }>; error?: { code: string } | null } }>(
    `(SELECT record, created_at FROM jobs WHERE world_id = $1 AND branch_id = $2 AND status IN ('queued','planning','generating','validating','preview','committing') ORDER BY created_at DESC LIMIT 20)
     UNION ALL
     (SELECT record, created_at FROM jobs WHERE world_id = $1 AND branch_id = $2 AND status IN ('applied','failed','cancelled','conflict') ORDER BY created_at DESC LIMIT 10)
     ORDER BY created_at DESC`,
    [world.id, branchId],
  );
  const sandboxes = await db.query<{ userId: string; provider: string; sandboxId: string | null; status: string; lastUsedAt: Date }>(
    `SELECT user_id AS "userId", provider, provider_sandbox_id AS "sandboxId", status, last_used_at AS "lastUsedAt" FROM sandboxes WHERE world_id = $1 AND branch_id = $2`,
    [world.id, branchId],
  );
  const showSandbox = (uid: string) => uid === userId || role === "owner";
  const sandboxOf = (uid: string) => {
    const sb = sandboxes.rows.find((x) => x.userId === uid);
    if (!sb) return null;
    return {
      provider: sb.provider,
      providerLabel: sb.provider === "archil" ? "Archil sandbox" : "Local sandbox (local dev mode, not Archil)",
      sandboxId: showSandbox(uid) ? sb.sandboxId : null,
      state: sb.status,
      lastUsedAt: sb.lastUsedAt.toISOString(),
    };
  };
  const agentJobs = [];
  for (const { record: j } of jobs.rows) {
    const st = await getAgentState(db, j.jobId).catch(() => null);
    const artifacts: Array<{ stepId: string; hash: string; kind: string }> = [];
    const workerJobs: Array<{ stepId: string; workerJobId: string; ms: number; outcome: string }> = [];
    for (const [stepId, c] of Object.entries(st?.checkpoint?.steps ?? {})) {
      for (const x of c.output.assets ?? []) artifacts.push({ stepId, hash: x.hash, kind: x.kind });
      for (const f of Object.values(c.output.files ?? {})) if (!artifacts.some((x) => x.hash === f)) artifacts.push({ stepId, hash: f, kind: "file" });
      if (c.output.worker) workerJobs.push({ stepId, workerJobId: c.output.worker.jobId, ms: c.output.worker.ms, outcome: c.output.worker.outcome });
    }
    agentJobs.push({
      jobId: j.jobId,
      creatorId: j.creatorId,
      mine: j.creatorId === userId,
      active: ACTIVE_JOB.has(j.status),
      status: j.status,
      progress: j.progress,
      label: st?.publicLabel ?? "Agent job",
      kind: st?.kind ?? "prompt",
      provider: j.provider,
      costCategory: j.costCategory,
      appliedRevision: j.appliedRevision ?? null,
      operationIds: j.operationIds ?? [],
      error: j.error ? { code: j.error.code } : null,
      timings: j.timings,
      steps: (j.steps ?? []).map((x) => ({ key: x.key, label: x.label, status: x.status })),
      sandbox: sandboxOf(j.creatorId),
      workerJobs,
      artifacts: artifacts.slice(0, 64),
    });
  }
  return {
    storage,
    branchAncestry,
    worldAncestry: branching.ancestry,
    saves: branching.saves,
    agentJobs,
    sandboxes: sandboxes.rows.map((x) => ({ userId: x.userId, mine: x.userId === userId, provider: x.provider, providerLabel: x.provider === "archil" ? "Archil sandbox" : "Local sandbox (local dev mode, not Archil)", sandboxId: showSandbox(x.userId) ? x.sandboxId : null, state: x.status, lastUsedAt: x.lastUsedAt.toISOString() })),
  };
}

export function historyRoutes(ctx: AppContext): Router {
  const r = Router();
  const db = ctx.db;

  const branchOf = async (worldId: string, branchId: string) => {
    if (!Id.safeParse(branchId).success) throw new ApiError(404, "notFound", "This branch does not exist.");
    const b = await getBranch(db, worldId, branchId);
    if (!b) throw new ApiError(404, "notFound", "This branch does not exist.");
    return b;
  };

  r.get("/worlds/:worldId/branches/:branchId/revisions", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branch = await branchOf(world.id, String(req.params.branchId));
    const q = HistoryQuery.parse(req.query);
    const limit = q.limit ?? 30;
    const rows = await db.query<RevisionRow>(
      `SELECT ${REVISION_COLS} FROM revisions r LEFT JOIN users u ON u.id = r.author_id
       WHERE r.world_id = $1 AND r.branch_id = $2 AND ($3::int IS NULL OR r.number < $3) ORDER BY r.number DESC LIMIT $4`,
      [world.id, branch.id, q.before ?? null, limit],
    );
    const list = rows.rows.map((x) => revisionDto(x, world.id, branch.id));
    res.json({ worldId: world.id, branchId: branch.id, head: branch.headRevision, revisions: list, nextBefore: list.length === limit ? list[list.length - 1]?.revision ?? null : null });
  });

  r.get("/worlds/:worldId/branches/:branchId/revisions/:revision", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branch = await branchOf(world.id, String(req.params.branchId));
    const n = z.coerce.number().int().min(1).safeParse(req.params.revision);
    if (!n.success) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    const { row, state, manifest } = await readRevisionState(ctx, world.id, world.storageDiskId, branch.id, n.data);
    res.json({
      ...revisionDto(row, world.id, branch.id),
      readOnly: true,
      state,
      terrainHeights: manifest.terrain.heights,
      assets: manifest.assets.filter((a) => a.kind !== "snapshot").map((a) => ({ hash: a.hash, kind: a.kind, bytes: a.bytes })),
    });
  });

  r.post("/worlds/:worldId/branches/:branchId/revisions/:revision/restore", requireAuth, authorize(db, "restoreRevision"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    const branch = await branchOf(world.id, String(req.params.branchId));
    const body = RestoreRequest.parse(req.body ?? {});
    const n = z.coerce.number().int().min(1).safeParse(req.params.revision);
    if (!n.success) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    const s = services(ctx);
    const { state: target } = await readRevisionState(ctx, world.id, world.storageDiskId, branch.id, n.data);
    let host;
    try {
      host = await s.registry.acquire(world.id, branch.id);
    } catch (err) {
      if (err instanceof LeaseUnavailableError) throw new ApiError(503, "worldBusy", "This world is open on another server right now. Try again in a few seconds.");
      throw err;
    }
    try {
      await host.service.drain();
      const current = host.service.state;
      const { changes, unsupported } = restoreChanges(current, target);
      if (changes.length === 0) {
        res.json({ restored: false, reason: "The world already matches that revision.", revision: current.revision, unsupported });
        return;
      }
      const groupId = createId("operation").replace(/^op_/, "grp_");
      const chunks: (typeof changes)[] = [];
      for (let i = 0; i < changes.length; i += 4000) chunks.push(changes.slice(i, i + 4000));
      const proposals: AttributedProposal[] = chunks.map((c, i) => ({
        schemaVersion: 1,
        operationId: i === 0 && body.operationId ? body.operationId : createId("operation"),
        worldId: world.id,
        branchId: branch.id,
        baseRevision: current.revision,
        label: `Restored version ${n.data}`,
        reads: [],
        changes: c,
        ...(chunks.length > 1 ? { groupId } : {}),
        actor: { userId: a.user.id, role, via: "manual" },
      }));
      const results = await host.commit(proposals);
      const last = results[results.length - 1];
      if (!last || (last.status !== "committed" && last.status !== "duplicate") || results.length !== proposals.length) {
        const bad = results.find((x) => x.status !== "committed" && x.status !== "duplicate");
        throw new ApiError(409, "conflict", "The restore could not be applied.", { status: bad?.status, ...(bad && "errors" in bad ? { errors: bad.errors.slice(0, 20) } : {}) });
      }
      res.json({ restored: true, fromRevision: n.data, revision: last.revision, revisionId: last.revisionId, manifestHash: last.manifestHash, operationIds: results.map((x) => ("operation" in x ? x.operation.operationId : null)), unsupported });
    } finally {
      await s.registry.release(host);
    }
  });

  r.get("/worlds/:worldId/behind", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId : world.defaultBranchId;
    const branch = await branchOf(world.id, branchId);
    const s = ctx.services;
    const head = await db.query<RevisionRow>(
      `SELECT ${REVISION_COLS} FROM revisions r LEFT JOIN users u ON u.id = r.author_id WHERE r.world_id = $1 AND r.branch_id = $2 AND r.number = $3`,
      [world.id, branch.id, branch.headRevision],
    );
    const lease = await db.query<{ holder: string | null; fencingToken: string; expiresAt: Date | null }>(
      `SELECT lease_holder AS holder, lease_fencing_token AS "fencingToken", lease_expires_at AS "expiresAt" FROM world_branches WHERE world_id = $1 AND id = $2`,
      [world.id, branch.id],
    );
    const host = s?.registry.get(world.id, branch.id);
    const rooms = s?.rooms?.rooms(world.id, branch.id) ?? [];
    const timings = host ? host.service.timings.slice(-20) : [];
    const avg = (k: "validateMs" | "blobsMs" | "manifestMs" | "dbMs" | "totalMs") => (timings.length ? Math.round((timings.reduce((x, t) => x + t[k], 0) / timings.length) * 100) / 100 : null);
    const provider = s?.storage.provider ?? null;
    const l = lease.rows[0];
    const a = auth(req);
    const extra = await behindExtras(ctx, world, branch.id, a.user.id, worldAccess(req).role);
    res.json({
      ...extra,
      worldId: world.id,
      branchId: branch.id,
      provenance: {
        storage: provider,
        label: provider === "archil" ? "Cloud disk (Archil)" : provider === "local" ? "Local disk on this server (not Archil)" : "No world storage (API-only mode)",
        region: world.storageRegion,
        diskId: world.storageDiskId,
      },
      revision: head.rows[0] ? revisionDto(head.rows[0], world.id, branch.id) : { revision: 0 },
      activeBuilders: rooms.flatMap((room) => room.players.filter((p) => p.connected && (p.role === "builder" || p.role === "owner")).map((p) => ({ userId: p.userId, displayName: p.name, role: p.role }))),
      rooms: rooms.map((room) => ({ roomId: room.roomId, target: room.target, players: room.players.length, tick: room.tick })),
      commitTimings: { recent: timings, mean: { validateMs: avg("validateMs"), blobsMs: avg("blobsMs"), manifestMs: avg("manifestMs"), dbMs: avg("dbMs"), totalMs: avg("totalMs") } },
      storageOperations: s ? s.storage.recorder.tail(40, world.storageDiskId) : [],
      branching: { url: `/api/worlds/${world.id}/behind/branching?branchId=${encodeURIComponent(branch.id)}` }, // --- branching: ancestry, saves, alternatives, releases
      lease: {
        holder: l?.holder ?? null,
        fencingToken: l ? Number(l.fencingToken) : 0,
        expiresAt: l?.expiresAt ? l.expiresAt.toISOString() : null,
        heldByThisProcess: host ? { ...host.lease.snapshot, expiresAt: host.lease.snapshot.expiresAt.toISOString(), acquiredAt: host.lease.snapshot.acquiredAt.toISOString() } : null,
      },
    });
  });

  return r;
}
