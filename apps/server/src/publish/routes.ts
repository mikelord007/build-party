/**
 * Publishing, gallery, remix and lineage routes (mounted under /api).
 *
 *   POST /api/worlds/:worldId/releases                 owner       publish (pins a revision, scrubbed + immutable)
 *   GET  /api/worlds/:worldId/releases                 observe     releases of a world
 *   GET  /api/me/releases                              signed in   releases I published
 *   GET  /api/releases/:releaseId                      release     release card (404 when not visible)
 *   GET  /api/releases/:releaseId/thumbnail            release     thumbnail image
 *   POST /api/releases/:releaseId/unpublish            world owner unpublish (files stay; play stops)
 *   POST /api/releases/:releaseId/remix                release     remix into a NEW world owned by the caller
 *   GET  /api/releases/:releaseId/lineage              release     lineage tree of the released world
 *   GET  /api/worlds/:worldId/lineage                  observe     lineage tree of a world
 *   GET  /api/gallery?cursor&limit                     signed in   public releases, newest first
 *
 * Every "cannot see" answer is 404 (never 403) so strangers learn nothing about private worlds.
 */
import type { GalleryCardDto, GalleryPage, ReleaseDto } from "@buildparty/protocol";
import { PublishBody, RemixBody } from "@buildparty/protocol";
import { Router } from "express";
import { z } from "zod";
import { auth, requireAuth } from "../auth/session.js";
import type { Queryable } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { authorize, resolveReleaseAccess, resolveWorldAccess, worldAccess } from "../worlds/authorize.js";
import { auditor, type BranchingDeps, branchOf, servicesOf } from "../branching/common.js";
import { sniffImage } from "../branching/routes.js";
import { lineageTree } from "./lineage.js";
import { getReleaseRow, RELEASE_COLS, releaseDto, publishRelease, remixRelease, type ReleaseRowFull } from "./publish.js";

const NOT_FOUND = () => new ApiError(404, "releaseNotFound", "This game does not exist or is not shared with you.");

export function publishRoutes(d: BranchingDeps): Router {
  const r = Router();
  const { ctx, limits } = d;
  const db = ctx.db;
  const audit = auditor(ctx);
  const s = () => servicesOf(ctx);

  const currentPlayers = (row: Pick<ReleaseRowFull, "id" | "worldId">): number =>
    (ctx.services?.rooms?.rooms(row.worldId) ?? []).filter((x) => x.target.kind === "release" && x.target.releaseId === row.id).reduce((n, x) => n + x.players.filter((p) => p.connected).length, 0);

  const dtoFor = async (q: Queryable, row: ReleaseRowFull, userId: string): Promise<ReleaseDto> => {
    const remixes = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM lineage l JOIN worlds w ON w.id = l.child_world_id WHERE l.source_release_id = $1 AND w.deleted_at IS NULL`, [row.id]);
    const lin = await q.query<{ w: string; rel: string | null }>(`SELECT source_world_id AS w, source_release_id AS rel FROM lineage WHERE child_world_id = $1 LIMIT 1`, [row.worldId]);
    let remixedFrom: ReleaseDto["remixedFrom"] = null;
    const l = lin.rows[0];
    if (l) {
      const srcAccess = await resolveWorldAccess(q, l.w, userId);
      const srcRel = l.rel ? await q.query<{ title: string; visibility: string }>(`SELECT title, visibility FROM releases WHERE id = $1 AND unpublished_at IS NULL`, [l.rel]) : null;
      const rel = srcRel?.rows[0];
      const relVisible = rel ? rel.visibility !== "private" || srcAccess !== null : false;
      if (srcAccess || relVisible) {
        remixedFrom = {
          releaseId: relVisible ? l.rel : null,
          worldId: srcAccess ? l.w : null,
          title: srcAccess ? srcAccess.world.title : (rel?.title ?? "Published game"),
        };
      } else {
        remixedFrom = { releaseId: null, worldId: null, title: "Private world" };
      }
    }
    return releaseDto(row, { currentPlayers: currentPlayers(row), remixCount: remixes.rows[0]?.n ?? 0, remixedFrom });
  };

  const visibleRelease = async (releaseId: string, userId: string): Promise<ReleaseRowFull> => {
    const access = await resolveReleaseAccess(db, releaseId, userId);
    if (!access) throw NOT_FOUND();
    const row = await getReleaseRow(db, releaseId);
    if (!row) throw NOT_FOUND();
    return row;
  };

  // ------------------------------------------------------------------------------ publish
  r.post("/worlds/:worldId/releases", requireAuth, authorize(db, "publish"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const body = PublishBody.parse(req.body ?? {});
    const branchId = body.branchId ?? world.defaultBranchId;
    await branchOf(db, world.id, branchId);
    const out = await publishRelease(db, s(), limits, d.scrubKey, { world, branchId, body, userId: a.user.id });
    await audit(req, { action: "release.published", worldId: world.id, targetType: "release", targetId: out.row.id, details: { revision: out.row.revision, visibility: out.row.visibility, remix: out.row.remix, files: out.row.fileCount, ms: out.timings.total } });
    res.status(201).json({ release: await dtoFor(db, out.row, a.user.id), timings: out.timings, scrub: { rewrittenBlobs: out.rewritten, scannedFiles: out.scanned } });
  });

  r.get("/worlds/:worldId/releases", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    const rows = await db.query<ReleaseRowFull>(`SELECT ${RELEASE_COLS} FROM releases r WHERE r.world_id = $1 ORDER BY r.published_at DESC LIMIT 100`, [world.id]);
    const out: ReleaseDto[] = [];
    for (const row of rows.rows) out.push(await dtoFor(db, row, a.user.id));
    res.json({ releases: out });
  });

  r.get("/me/releases", requireAuth, async (req, res) => {
    const a = auth(req);
    const rows = await db.query<ReleaseRowFull>(
      `SELECT ${RELEASE_COLS} FROM releases r JOIN worlds w ON w.id = r.world_id WHERE r.published_by = $1 AND w.deleted_at IS NULL ORDER BY r.published_at DESC LIMIT 200`,
      [a.user.id],
    );
    const out: ReleaseDto[] = [];
    for (const row of rows.rows) out.push(await dtoFor(db, row, a.user.id));
    res.json({ releases: out });
  });

  // ------------------------------------------------------------------------------ release
  r.get("/releases/:releaseId", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await visibleRelease(String(req.params.releaseId), a.user.id);
    res.json({ release: await dtoFor(db, row, a.user.id) });
  });

  r.get("/releases/:releaseId/thumbnail", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await visibleRelease(String(req.params.releaseId), a.user.id);
    if (!row.thumbnailHash) throw new ApiError(404, "notFound", "No thumbnail.");
    const w = await db.query<{ loc: string }>(`SELECT storage_disk_id AS loc FROM worlds WHERE id = $1`, [row.worldId]);
    const bytes = await s().storage.open(w.rows[0]!.loc).getBlob(row.thumbnailHash, "preview");
    res.setHeader("Content-Type", sniffImage(bytes) ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", row.visibility === "public" ? "public, max-age=31536000, immutable" : "private, max-age=31536000, immutable");
    res.setHeader("ETag", `"${row.thumbnailHash}"`);
    res.status(200).end(Buffer.from(bytes));
  });

  r.post("/releases/:releaseId/unpublish", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await getReleaseRow(db, String(req.params.releaseId));
    const access = row ? await resolveWorldAccess(db, row.worldId, a.user.id) : null;
    if (!row || !access?.membership) throw NOT_FOUND();
    if (access.role !== "owner") throw new ApiError(403, "forbidden", "Only the world owner can unpublish.");
    if (!row.unpublishedAt) await db.query(`UPDATE releases SET unpublished_at = now() WHERE id = $1 AND unpublished_at IS NULL`, [row.id]);
    await audit(req, { action: "release.unpublished", worldId: row.worldId, targetType: "release", targetId: row.id });
    res.json({ release: await dtoFor(db, (await getReleaseRow(db, row.id))!, a.user.id) });
  });

  r.post("/releases/:releaseId/remix", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await visibleRelease(String(req.params.releaseId), a.user.id);
    const body = RemixBody.parse(req.body ?? {});
    const out = await remixRelease(db, s(), limits, { release: row, userId: a.user.id, title: body.title });
    await audit(req, { action: "release.remixed", worldId: out.worldId, targetType: "release", targetId: row.id, details: { mode: out.storage.mode, revision: out.revision } });
    res.status(201).json(out);
  });

  // ------------------------------------------------------------------------------ lineage
  r.get("/worlds/:worldId/lineage", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world } = worldAccess(req);
    res.json(await lineageTree(db, world.id, a.user.id));
  });

  r.get("/releases/:releaseId/lineage", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await visibleRelease(String(req.params.releaseId), a.user.id);
    res.json({ releaseId: row.id, ...(await lineageTree(db, row.worldId, a.user.id)) });
  });

  // ------------------------------------------------------------------------------ gallery
  const GalleryQuery = z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(50).default(20) });
  r.get("/gallery", requireAuth, async (req, res) => {
    const q = GalleryQuery.safeParse(req.query);
    if (!q.success) throw new ApiError(400, "invalidRequest", "Bad gallery query.");
    let after: { at: Date; id: string } | null = null;
    if (q.data.cursor) {
      const [iso, id] = Buffer.from(q.data.cursor, "base64url").toString("utf8").split("|");
      const at = new Date(iso ?? "");
      if (!id || Number.isNaN(at.getTime())) throw new ApiError(400, "invalidRequest", "Bad gallery cursor.");
      after = { at, id };
    }
    const rows = await db.query<ReleaseRowFull>(
      `SELECT ${RELEASE_COLS} FROM releases r JOIN worlds w ON w.id = r.world_id
       WHERE r.visibility = 'public' AND r.unpublished_at IS NULL AND w.deleted_at IS NULL
         AND ($1::timestamptz IS NULL OR (date_trunc('milliseconds', r.published_at), r.id) < ($1::timestamptz, $2::text))
       ORDER BY date_trunc('milliseconds', r.published_at) DESC, r.id DESC LIMIT $3`,
      [after?.at ?? null, after?.id ?? "", q.data.limit + 1],
    );
    const page = rows.rows.slice(0, q.data.limit);
    const cards: GalleryCardDto[] = page.map((row) => ({
      releaseId: row.id,
      title: row.title,
      creatorName: row.creatorName ?? "Someone",
      thumbnail: row.thumbnailHash ? { hash: row.thumbnailHash, url: `/api/releases/${row.id}/thumbnail` } : null,
      playCount: Number(row.playCount),
      currentPlayers: currentPlayers(row),
      remixAllowed: row.remix !== "none",
      publishedAt: row.publishedAt.toISOString(),
      play: { ticketUrl: `/api/releases/${row.id}/room-ticket` },
    }));
    const last = page[page.length - 1];
    const out: GalleryPage = { cards, nextCursor: rows.rows.length > q.data.limit && last ? Buffer.from(`${last.publishedAt.toISOString()}|${last.id}`).toString("base64url") : null };
    res.json(out);
  });

  return r;
}
