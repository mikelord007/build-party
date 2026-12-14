/**
 * Saves, history thumbnails, compare, fork and import routes.
 *
 *   GET  /api/worlds/:worldId/saves[?branchId=]                          observe
 *   POST /api/worlds/:worldId/saves                                       edit     CreateSaveBody -> { save }
 *   GET  /api/worlds/:worldId/saves/:saveId                               observe  -> { save }
 *   GET  /api/worlds/:worldId/saves/:saveId/snapshot                      observe  read-only state of that version
 *   POST /api/worlds/:worldId/branches/:branchId/revisions/:rev/thumbnail edit     ThumbnailUploadBody -> { hash, url }
 *   POST /api/worlds/:worldId/branches/:branchId/revisions/:rev/thumbnail/render  edit (worker renderPreview fallback)
 *   GET  /api/worlds/:worldId/branches/:branchId/revisions/:rev/thumbnail observe  image/png | image/webp
 *   GET  /api/worlds/:worldId/branches/:branchId/compare?from=&to=        observe  CompareDto
 *   POST /api/worlds/:worldId/fork                                        edit     ForkWorldBody -> ForkResultDto
 *   POST /api/worlds/:worldId/import                                      edit     ImportBody -> { import: ImportDto }
 *   GET  /api/worlds/:worldId/imports[?branchId=]                         observe  per-entity import attribution (WorldImportsResponse)
 *   GET  /api/worlds/:worldId/imports/:importId                           edit
 *   POST /api/worlds/:worldId/imports/:importId/(apply|reject|revert)     edit
 *   GET  /api/worlds/:worldId/behind/branching[?branchId=]                observe  "Behind the world" branching block
 */
import { CreateSaveBody, type EntityImportAttribution, ForkWorldBody, ImportBody, ThumbnailUploadBody, type WorldImportsResponse } from "@buildparty/protocol";
import { Router } from "express";
import { z } from "zod";
import { auth, requireAuth } from "../auth/session.js";
import { ApiError } from "../http/errors.js";
import { authorize, resolveWorldAccess, worldAccess } from "../worlds/authorize.js";
import { readRevisionState } from "../worlds/history-routes.js";
import { auditor, type BranchingDeps, branchOf, countToday, capExceeded, servicesOf, thumbnailUrl } from "./common.js";
import { compareStates } from "./compare.js";
import { forkWorld } from "./fork.js";
import { applyImport, getImport, importDto, listEntityImports, rejectImport, revertImport, startImport } from "./import.js";
import { behindBranching } from "./behind.js";
import { createNamedSave, getSave, SAVE_COLS, SAVE_FROM, saveDto, type SaveRow } from "./saves.js";

const MAX_THUMBNAIL_BYTES = 256 * 1024;
const RevParam = z.coerce.number().int().min(1);

export function sniffImage(b: Uint8Array): "image/png" | "image/webp" | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length > 12 && Buffer.from(b.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(b.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function branchingRoutes(d: BranchingDeps): Router {
  const r = Router();
  const { ctx, limits } = d;
  const db = ctx.db;
  const audit = auditor(ctx);
  const s = () => servicesOf(ctx);

  // ------------------------------------------------------------------------------ saves
  r.get("/worlds/:worldId/saves", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId : world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const rows = await db.query<SaveRow>(`SELECT ${SAVE_COLS} FROM ${SAVE_FROM} WHERE c.world_id = $1 AND c.branch_id = $2 AND c.manifest_hash IS NOT NULL ORDER BY c.created_at DESC LIMIT 100`, [world.id, branchId]);
    res.json({ worldId: world.id, branchId, saves: rows.rows.map(saveDto) });
  });

  r.post("/worlds/:worldId/saves", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const body = CreateSaveBody.parse(req.body ?? {});
    const branchId = body.branchId ?? world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const n = await countToday(db, `SELECT count(*)::int AS n FROM checkpoints WHERE created_by = $1 AND created_at > now() - interval '1 day'`, [a.user.id]);
    if (n >= limits.savesPerDay) throw capExceeded("saves", limits.savesPerDay);
    const created = await createNamedSave(db, s(), { world, branchId, revision: body.revision, label: body.label, note: body.note, userId: a.user.id, via: "manual", kind: "named_save", thumbnail: body.thumbnail });
    await audit(req, { action: "save.created", worldId: world.id, targetType: "save", targetId: created.row.id, details: { revision: created.row.revision, provider: created.record.provider.provider, ms: created.ms } });
    res.status(201).json({ save: saveDto(created.row) });
  });

  r.get("/worlds/:worldId/saves/:saveId", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const row = await getSave(db, world.id, String(req.params.saveId));
    if (!row) throw new ApiError(404, "notFound", "That save does not exist.");
    res.json({ save: saveDto(row) });
  });

  r.get("/worlds/:worldId/saves/:saveId/snapshot", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const row = await getSave(db, world.id, String(req.params.saveId));
    if (!row) throw new ApiError(404, "notFound", "That save does not exist.");
    const { state, manifest } = await readRevisionState(ctx, world.id, world.storageDiskId, row.branchId, row.revision);
    res.json({ save: saveDto(row), readOnly: true, revision: row.revision, revisionId: row.revisionId, state, terrainHeights: manifest.terrain.heights, assets: manifest.assets.filter((x) => x.kind !== "snapshot").map((x) => ({ hash: x.hash, kind: x.kind, bytes: x.bytes })) });
  });

  // ------------------------------------------------------------------------------ thumbnails
  r.post("/worlds/:worldId/branches/:branchId/revisions/:revision/thumbnail", requireAuth, authorize(db, "edit"), async (req, res) => {
    const { world } = worldAccess(req);
    const branch = await branchOf(db, world.id, String(req.params.branchId));
    const n = RevParam.safeParse(req.params.revision);
    if (!n.success) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    const body = ThumbnailUploadBody.parse(req.body ?? {});
    const bytes = new Uint8Array(Buffer.from(body.data, "base64"));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_THUMBNAIL_BYTES) throw new ApiError(413, "payloadTooLarge", `Thumbnails must be at most ${MAX_THUMBNAIL_BYTES / 1024} KiB.`);
    const sniffed = sniffImage(bytes);
    if (!sniffed || sniffed !== body.mime) throw new ApiError(400, "invalidRequest", "Thumbnails must be PNG or WebP images.");
    const rev = await db.query(`SELECT 1 FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branch.id, n.data]);
    if ((rev.rowCount ?? 0) === 0) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    const put = await s().storage.open(world.storageDiskId).putBlob("preview", bytes, { mime: sniffed });
    await db.query(`UPDATE revisions SET thumbnail_hash = $4 WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branch.id, n.data, put.hash]);
    res.status(201).json({ hash: put.hash, url: thumbnailUrl(world.id, branch.id, n.data), bytes: put.size, mime: sniffed, source: "upload" });
  });

  r.post("/worlds/:worldId/branches/:branchId/revisions/:revision/thumbnail/render", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const branch = await branchOf(db, world.id, String(req.params.branchId));
    const n = RevParam.safeParse(req.params.revision);
    if (!n.success) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    const ws = d.workspaces();
    if (!ws) throw new ApiError(503, "agentUnavailable", "Preview rendering needs the worker, which is off on this server.");
    const { row, state } = await readRevisionState(ctx, world.id, world.storageDiskId, branch.id, n.data);
    const disk = s().storage.open(world.storageDiskId);
    const roots = Object.values(state.entities).filter((e) => e.parent === null && e.assets.model).slice(0, 12);
    const inputs: Record<string, Uint8Array> = {};
    const items = [];
    for (const [i, e] of roots.entries()) {
      const bytes = await disk.getBlob(e.assets.model!, undefined).catch(() => null);
      if (!bytes) continue;
      inputs[`in/m${i}.glb`] = bytes;
      const q = e.transform.rotation;
      items.push({ glb: `in/m${i}.glb`, position: e.transform.position, yawDeg: (2 * Math.atan2(q[1], q[3]) * 180) / Math.PI, scale: e.transform.scale[0] });
    }
    const t0 = performance.now();
    const jobId = `thumb-${row.id.slice(-12)}-${Date.now().toString(36)}`;
    const result = await ws.runTool({ userId: a.user.id, worldId: world.id, branchId: branch.id }, { workerJobId: jobId, tool: "renderPreview", args: { items, size: 256, views: [{ name: "iso", kind: "iso", yawDeg: 35, pitchDeg: 30 }] }, seed: 1, inputs, world: { revisionId: row.id, manifestHash: row.manifestHash }, timeoutMs: 180_000 });
    if (result.exitCode !== 0 || !result.result) throw new ApiError(502, "internal", "The preview renderer failed.", { outcome: result.outcome, error: result.error?.code ?? null });
    await ws.importOutputs(result, disk);
    const img = (result.result as { images: { file: { sha256: string } }[] }).images[0];
    if (!img) throw new ApiError(502, "internal", "The preview renderer produced no image.");
    await db.query(`UPDATE revisions SET thumbnail_hash = $4 WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branch.id, n.data, img.file.sha256]);
    res.status(201).json({ hash: img.file.sha256, url: thumbnailUrl(world.id, branch.id, n.data), source: "renderPreview", provenance: ws.mode, ms: Math.round(performance.now() - t0), items: items.length });
  });

  r.get("/worlds/:worldId/branches/:branchId/revisions/:revision/thumbnail", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branch = await branchOf(db, world.id, String(req.params.branchId));
    const n = RevParam.safeParse(req.params.revision);
    if (!n.success) throw new ApiError(404, "notFound", "No thumbnail.");
    const r2 = await db.query<{ h: string | null }>(`SELECT thumbnail_hash AS h FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branch.id, n.data]);
    const hash = r2.rows[0]?.h;
    if (!hash) throw new ApiError(404, "notFound", "No thumbnail.");
    const bytes = await s().storage.open(world.storageDiskId).getBlob(hash, "preview");
    res.setHeader("Content-Type", sniffImage(bytes) ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // The URL names a revision, whose thumbnail can be replaced: short cache, hash ETag.
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("ETag", `"${hash}"`);
    res.status(200).end(Buffer.from(bytes));
  });

  // ------------------------------------------------------------------------------ compare
  r.get("/worlds/:worldId/branches/:branchId/compare", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world } = worldAccess(req);
    const branch = await branchOf(db, world.id, String(req.params.branchId));
    const q = z.strictObject({ from: RevParam, to: RevParam }).safeParse(req.query);
    if (!q.success) throw new ApiError(400, "invalidRequest", "Give from and to version numbers.");
    const [a, b] = await Promise.all([readRevisionState(ctx, world.id, world.storageDiskId, branch.id, q.data.from), readRevisionState(ctx, world.id, world.storageDiskId, branch.id, q.data.to)]);
    res.json(compareStates({ revision: q.data.from, revisionId: a.row.id, state: a.state, heights: a.manifest.terrain.heights }, { revision: q.data.to, revisionId: b.row.id, state: b.state, heights: b.manifest.terrain.heights }));
  });

  // ------------------------------------------------------------------------------ fork
  r.post("/worlds/:worldId/fork", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const body = ForkWorldBody.parse(req.body ?? {});
    const branchId = body.branchId ?? world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const out = await forkWorld(db, s(), limits, { source: world, branchId, saveId: body.saveId, title: body.title, userId: a.user.id });
    await audit(req, { action: "world.forked", worldId: world.id, targetType: "world", targetId: out.worldId, details: { revision: out.revision, checkpointId: out.source.checkpointId, branch: out.storage.branch, timings: out.timings } });
    res.status(201).json(out);
  });

  // ------------------------------------------------------------------------------ import
  r.post("/worlds/:worldId/import", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    const body = ImportBody.parse(req.body ?? {});
    const branchId = body.branchId ?? world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const row = await startImport(db, s(), limits, { world, branchId, userId: a.user.id, role, body });
    await audit(req, { action: "world.import", worldId: world.id, targetType: "import", targetId: row.id, details: { status: row.status, sourceWorldId: row.sourceReleaseId ? null : row.sourceWorldId, sourceReleaseId: row.sourceReleaseId, entities: row.entityIds.length } });
    res.status(row.status === "applied" ? 201 : 200).json({ import: importDto(row) });
  });

  r.get("/worlds/:worldId/imports", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId : world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const rows = await listEntityImports(db, world.id, branchId);
    // The source world id is only shown to callers who can open that world.
    const canOpen = new Map<string, boolean>();
    for (const w of new Set(rows.map((x) => x.sourceWorldId))) canOpen.set(w, (await resolveWorldAccess(db, w, a.user.id)) !== null);
    // ... and the source title only to those, or when the source is a live PUBLIC release.
    const relIds = [...new Set(rows.map((x) => x.sourceReleaseId).filter((x): x is string => x !== null))];
    const publicRel = new Set(
      relIds.length
        ? (await db.query<{ id: string }>(`SELECT id FROM releases WHERE id = ANY($1::text[]) AND visibility = 'public' AND unpublished_at IS NULL`, [relIds])).rows.map((x) => x.id)
        : [],
    );
    const imports: EntityImportAttribution[] = rows.map((x) => ({
      entityId: x.entityId,
      importId: x.importId,
      sourceWorldId: canOpen.get(x.sourceWorldId) ? x.sourceWorldId : null,
      sourceReleaseId: x.sourceReleaseId,
      sourceTitle: canOpen.get(x.sourceWorldId) || (x.sourceReleaseId !== null && publicRel.has(x.sourceReleaseId)) ? x.sourceTitle : null,
      sourceRevision: x.sourceRevision,
      importedBy: x.importedBy ? { userId: x.importedBy, displayName: x.importedByName ?? "Someone" } : null,
      at: x.at.toISOString(),
    }));
    const out: WorldImportsResponse = { worldId: world.id, branchId, imports };
    res.json(out);
  });

  const loadImport = async (worldId: string, id: string) => {
    const row = await getImport(db, worldId, id);
    if (!row) throw new ApiError(404, "notFound", "That import does not exist.");
    return row;
  };
  r.get("/worlds/:worldId/imports/:importId", requireAuth, authorize(db, "edit"), async (req, res) => {
    const { world } = worldAccess(req);
    res.json({ import: importDto(await loadImport(world.id, String(req.params.importId))) });
  });
  r.post("/worlds/:worldId/imports/:importId/apply", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    const row = await applyImport(db, s(), limits, { world, row: await loadImport(world.id, String(req.params.importId)), userId: a.user.id, role });
    await audit(req, { action: "world.import.applied", worldId: world.id, targetType: "import", targetId: row.id });
    res.json({ import: importDto(row) });
  });
  r.post("/worlds/:worldId/imports/:importId/reject", requireAuth, authorize(db, "edit"), async (req, res) => {
    const { world } = worldAccess(req);
    const row = await loadImport(world.id, String(req.params.importId));
    await rejectImport(db, row);
    res.json({ import: importDto((await getImport(db, world.id, row.id))!) });
  });
  r.post("/worlds/:worldId/imports/:importId/revert", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    const row = await revertImport(db, s(), { world, row: await loadImport(world.id, String(req.params.importId)), userId: a.user.id, role });
    await audit(req, { action: "world.import.reverted", worldId: world.id, targetType: "import", targetId: row.id });
    res.json({ import: importDto(row) });
  });

  // ------------------------------------------------------------------------------ behind the world
  r.get("/worlds/:worldId/behind/branching", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId : world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    res.json(await behindBranching(ctx, world, branchId, a.user.id));
  });

  return r;
}
