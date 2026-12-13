/**
 * Alternatives routes (mounted under /api). A set is visible ONLY to its creator, and only while
 * the creator can still edit the world; everything else answers 404.
 *
 *   POST /api/worlds/:worldId/alternatives                    edit + costlyOperation   start (202, runs in background)
 *   GET  /api/worlds/:worldId/alternatives[?branchId=]        edit                     my sets on this branch
 *   GET  /api/alternatives/:setId                             creator                  set + variants
 *   GET  /api/alternatives/:setId/variants/:index/thumbnail   creator                  renderPreview image
 *   GET  /api/alternatives/:setId/variants/:index/preview     creator                  ephemeral state (base + variant, in memory)
 *   GET  /api/alternatives/:setId/assets/:hash                creator                  variant files + frozen base assets
 *   POST /api/alternatives/:setId/choose   {index}            creator                  commit one variant as a normal proposal
 *   POST /api/alternatives/:setId/discard                     creator                  close the set (variants stay retrievable)
 */
import { AlternativesBody, ChooseAlternativeBody } from "@buildparty/protocol";
import { Router } from "express";
import { auth, requireAuth } from "../auth/session.js";
import { ApiError } from "../http/errors.js";
import { authorize, resolveWorldAccess, roleCan, worldAccess } from "../worlds/authorize.js";
import { indexManifest } from "../assets/gateway.js";
import { auditor, type BranchingDeps, branchOf, servicesOf } from "../branching/common.js";
import { sniffImage } from "../branching/routes.js";
import { type AlternativeSetRow, type AlternativesService, setDto } from "./service.js";

const HASH = /^sha256:[0-9a-f]{64}$/;

function mimeOf(b: Uint8Array): string {
  if (b.length >= 4 && b[0] === 0x67 && b[1] === 0x6c && b[2] === 0x54 && b[3] === 0x46) return "model/gltf-binary";
  const img = sniffImage(b);
  if (img) return img;
  if (b.length > 0 && (b[0] === 0x7b || b[0] === 0x5b)) return "application/json";
  return "application/octet-stream";
}

export function alternativesRoutes(d: BranchingDeps, svc: AlternativesService): Router {
  const r = Router();
  const { ctx } = d;
  const db = ctx.db;
  const audit = auditor(ctx);
  const s = () => servicesOf(ctx);

  /** The set, its world, and the caller's role, or 404. */
  const mine = async (setId: string, userId: string) => {
    const row = /^alt-[0-9a-f]{20}$/.test(setId) ? await svc.get(setId) : null;
    if (!row || row.createdBy !== userId) throw new ApiError(404, "notFound", "That set of alternatives does not exist.");
    const access = await resolveWorldAccess(db, row.worldId, userId);
    if (!access?.membership || !roleCan(access.role, "edit")) throw new ApiError(404, "notFound", "That set of alternatives does not exist.");
    return { row, world: access.world, role: access.role };
  };
  const variantOf = (row: AlternativeSetRow, raw: unknown) => {
    const i = Number(raw);
    const v = Number.isInteger(i) ? row.variants[i] : undefined;
    if (!v) throw new ApiError(404, "notFound", "No such alternative.");
    return v;
  };

  r.post("/worlds/:worldId/alternatives", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world, role } = worldAccess(req);
    if (!roleCan(role, "costlyOperation")) throw new ApiError(403, "forbidden", "Your role cannot start high-cost generations.");
    if ((req.body as { confirmHighCost?: unknown } | undefined)?.confirmHighCost !== true) {
      throw new ApiError(402, "highCostConfirmationRequired", "Alternatives run several generations at once; confirm the high cost first (confirmHighCost: true).");
    }
    const body = AlternativesBody.parse(req.body ?? {});
    const branchId = body.branchId ?? world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const row = await svc.start({ world, branchId, userId: a.user.id, body });
    await audit(req, { action: "alternatives.started", worldId: world.id, targetType: "alternatives", targetId: row.id, details: { kind: row.kind, count: row.variants.length, provider: row.provider } });
    res.status(202).json({ set: setDto(row) });
  });

  r.get("/worlds/:worldId/alternatives", requireAuth, authorize(db, "edit"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const branchId = typeof req.query.branchId === "string" ? req.query.branchId : world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    res.json({ sets: (await svc.list(world.id, branchId, a.user.id)).map(setDto) });
  });

  r.get("/alternatives/:setId", requireAuth, async (req, res) => {
    const { row } = await mine(String(req.params.setId), auth(req).user.id);
    res.json({ set: setDto(row) });
  });

  r.get("/alternatives/:setId/variants/:index/thumbnail", requireAuth, async (req, res) => {
    const { row, world } = await mine(String(req.params.setId), auth(req).user.id);
    const v = variantOf(row, req.params.index);
    if (!v.thumbnail) throw new ApiError(404, "notFound", "No thumbnail.");
    const bytes = await s().storage.open(world.storageDiskId).getBlob(v.thumbnail.hash, "preview");
    res.setHeader("Content-Type", sniffImage(bytes) ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.status(200).end(Buffer.from(bytes));
  });

  r.get("/alternatives/:setId/variants/:index/preview", requireAuth, async (req, res) => {
    const { row, world } = await mine(String(req.params.setId), auth(req).user.id);
    const v = variantOf(row, req.params.index);
    const p = await svc.preview(row, v.index, world);
    res.json({ setId: row.id, index: v.index, ephemeral: true, baseRevision: row.baseRevision, state: p.state, assets: p.assets, assetUrl: `/api/alternatives/${row.id}/assets/` });
  });

  r.get("/alternatives/:setId/assets/:hash", requireAuth, async (req, res) => {
    const { row, world } = await mine(String(req.params.setId), auth(req).user.id);
    const hash = String(req.params.hash);
    if (!HASH.test(hash)) throw new ApiError(404, "notFound", "Not found.");
    const disk = s().storage.open(world.storageDiskId);
    const variantFiles = new Set(row.variants.flatMap((v) => [...(v.files ?? []), ...(v.modelHash ? [v.modelHash] : []), ...(v.entitiesHash ? [v.entitiesHash] : [])]));
    let mime: string | null = null;
    if (!variantFiles.has(hash)) {
      const { manifest } = await disk.readRevision(row.baseRevisionId);
      const allowed = indexManifest(manifest).get(hash);
      if (!allowed) throw new ApiError(404, "notFound", "Not found.");
      mime = allowed.mime;
    }
    const bytes = await disk.getBlob(hash).catch(() => null);
    if (!bytes) throw new ApiError(404, "notFound", "Not found.");
    res.setHeader("Content-Type", mime ?? mimeOf(bytes));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.setHeader("ETag", `"${hash}"`);
    res.status(200).end(Buffer.from(bytes));
  });

  r.post("/alternatives/:setId/choose", requireAuth, async (req, res) => {
    const a = auth(req);
    const { row, world, role } = await mine(String(req.params.setId), a.user.id);
    const body = ChooseAlternativeBody.parse(req.body ?? {});
    const out = await svc.choose(row, body.index, world, { userId: a.user.id, role });
    await audit(req, { action: "alternatives.chosen", worldId: world.id, targetType: "alternatives", targetId: row.id, details: { index: body.index, revision: out.chosen?.revision ?? null } });
    res.json({ set: setDto(out) });
  });

  r.post("/alternatives/:setId/discard", requireAuth, async (req, res) => {
    const a = auth(req);
    const { row, world } = await mine(String(req.params.setId), a.user.id);
    const out = await svc.discard(row);
    await audit(req, { action: "alternatives.discarded", worldId: world.id, targetType: "alternatives", targetId: row.id });
    res.json({ set: setDto(out) });
  });

  return r;
}
