/**
 * Publishing, gallery, remix and lineage routes (mounted under /api).
 *
 *   POST /api/worlds/:worldId/releases                 owner       publish (pins a revision, scrubbed + immutable)
 *   GET  /api/worlds/:worldId/releases                 observe     releases of a world
 *   GET  /api/me/releases                              signed in   releases I published
 *   GET  /api/releases/:releaseId                      release     release card (404 when not visible)
 *   GET  /api/releases/:releaseId/thumbnail[?v=]       release     cover image (signed out: public + link releases)
 *   POST /api/releases/:releaseId/cover                world owner replace the cover picture (raw image/png | image/webp)
 *   POST /api/releases/:releaseId/unpublish            world owner unpublish (files stay; play stops)
 *   POST /api/releases/:releaseId/remix                release     remix into a NEW world owned by the caller
 *   GET  /api/releases/:releaseId/lineage              release     lineage tree of the released world
 *   GET  /api/worlds/:worldId/lineage                  observe     lineage tree of a world
 *   GET  /api/releases/:releaseId/state                release     read-only (scrubbed) state + remixAllowed / canImport
 *   GET  /api/gallery?cursor&limit                     anyone      public releases, newest first (signed out: rate-limited per IP)
 *
 * Every "cannot see" answer is 404 (never 403) so strangers learn nothing about private worlds.
 */
import type { GalleryCardExtDto, GalleryPageExt, ReleaseCoverResponse, ReleaseDto, ReleaseStateResponse } from "@buildparty/protocol";
import { PublishBody, RELEASE_COVER, releaseCoverUrl, RemixBody } from "@buildparty/protocol";
import express, { Router } from "express";
import { z } from "zod";
import { auth, requireAuth } from "../auth/session.js";
import type { Queryable } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { createRateLimiter, rateLimit } from "../http/rate-limit.js";
import { RAW_IMAGE_BODY_TYPES } from "../http/security.js";
import { loadWorldState } from "../world/codec.js";
import { loadReleaseContent } from "./loader.js";
import { authorize, resolveReleaseAccess, resolveWorldAccess, worldAccess } from "../worlds/authorize.js";
import { auditor, type BranchingDeps, branchOf, servicesOf } from "../branching/common.js";
import { lineageTree } from "./lineage.js";
import { checkCoverImage, coverCacheControl, fillLooks, sniffCover } from "./cover.js";
import { getReleaseRow, lookOf, RELEASE_COLS, releaseDto, publishRelease, remixRelease, type ReleaseRowFull } from "./publish.js";

const NOT_FOUND = () => new ApiError(404, "releaseNotFound", "This game does not exist or is not shared with you.");

export function publishRoutes(d: BranchingDeps): Router {
  const r = Router();
  const { ctx, limits } = d;
  const db = ctx.db;
  const audit = auditor(ctx);
  const s = () => servicesOf(ctx);

  const currentPlayers = (row: Pick<ReleaseRowFull, "id" | "worldId">): number =>
    (ctx.services?.rooms?.rooms(row.worldId) ?? []).filter((x) => x.target.kind === "release" && x.target.releaseId === row.id).reduce((n, x) => n + x.players.filter((p) => p.connected).length, 0);

  /**
   * Where `worldId` was remixed / forked from, as the caller may see it. Anonymous callers (null)
   * only see source world ids of PUBLIC worlds.
   */
  const remixedFromFor = async (q: Queryable, worldId: string, userId: string | null): Promise<ReleaseDto["remixedFrom"]> => {
    const lin = await q.query<{ w: string; rel: string | null }>(`SELECT source_world_id AS w, source_release_id AS rel FROM lineage WHERE child_world_id = $1 LIMIT 1`, [worldId]);
    const l = lin.rows[0];
    if (!l) return null;
    let srcAccess: { world: { title: string } } | null;
    if (userId) srcAccess = await resolveWorldAccess(q, l.w, userId);
    else {
      const w = await q.query<{ title: string }>(`SELECT title FROM worlds WHERE id = $1 AND deleted_at IS NULL AND visibility = 'public'`, [l.w]);
      srcAccess = w.rows[0] ? { world: w.rows[0] } : null;
    }
    const srcRel = l.rel ? await q.query<{ title: string; visibility: string }>(`SELECT title, visibility FROM releases WHERE id = $1 AND unpublished_at IS NULL`, [l.rel]) : null;
    const rel = srcRel?.rows[0];
    const relVisible = rel ? (userId ? rel.visibility !== "private" || srcAccess !== null : rel.visibility === "public") : false;
    if (srcAccess || relVisible) {
      return {
        releaseId: relVisible ? l.rel : null,
        worldId: srcAccess ? l.w : null,
        title: srcAccess ? srcAccess.world.title : (rel?.title ?? "Published game"),
      };
    }
    return { releaseId: null, worldId: null, title: "Private world" };
  };

  const remixCountOf = async (q: Queryable, releaseIds: string[]): Promise<Map<string, number>> => {
    const out = new Map<string, number>();
    if (releaseIds.length === 0) return out;
    const r = await q.query<{ id: string; n: number }>(
      `SELECT l.source_release_id AS id, count(*)::int AS n FROM lineage l JOIN worlds w ON w.id = l.child_world_id
       WHERE l.source_release_id = ANY($1::text[]) AND w.deleted_at IS NULL GROUP BY l.source_release_id`,
      [releaseIds],
    );
    for (const x of r.rows) out.set(x.id, x.n);
    return out;
  };

  const dtoFor = async (q: Queryable, row: ReleaseRowFull, userId: string): Promise<ReleaseDto> => {
    const remixes = await remixCountOf(q, [row.id]);
    const remixedFrom = await remixedFromFor(q, row.worldId, userId);
    return releaseDto(row, { currentPlayers: currentPlayers(row), remixCount: remixes.get(row.id) ?? 0, remixedFrom });
  };

  const visibleRelease = async (releaseId: string, userId: string): Promise<ReleaseRowFull> => {
    const access = await resolveReleaseAccess(db, releaseId, userId);
    if (!access) throw NOT_FOUND();
    const row = await getReleaseRow(db, releaseId);
    if (!row) throw NOT_FOUND();
    return row;
  };

  /** Per-IP limit for requests WITHOUT a session (signed-in requests already have per-user limits). */
  const anonLimiter = rateLimit(ctx.limiters.publicRead, (req) => [req.auth ? null : `ip:${req.ip}`]);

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
    if (ctx.services) await fillLooks(db, ctx.services.storage, rows.rows.filter((x) => !x.unpublishedAt));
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

  // Signed out: PUBLIC releases (anonymous gallery cards) and LINK releases (whoever holds the release
  // id has the link; link-preview crawlers fetch the cover named in /play/:id's og:image). Never private.
  r.get("/releases/:releaseId/thumbnail", anonLimiter, async (req, res) => {
    let row: ReleaseRowFull;
    if (req.auth) row = await visibleRelease(String(req.params.releaseId), req.auth.user.id);
    else {
      const found = await getReleaseRow(db, String(req.params.releaseId));
      if (!found || found.unpublishedAt || (found.visibility !== "public" && found.visibility !== "link")) throw NOT_FOUND();
      row = found;
    }
    if (!row.thumbnailHash) throw new ApiError(404, "notFound", "No thumbnail.");
    const w = await db.query<{ loc: string }>(`SELECT storage_disk_id AS loc FROM worlds WHERE id = $1`, [row.worldId]);
    // The cover can be replaced (POST .../cover): `?v=<hash prefix>` URLs (what the API hands out) are
    // immutable; the bare URL (link previews, older clients) is cached briefly and revalidated by ETag.
    const etag = `"${row.thumbnailHash}"`;
    res.setHeader("Cache-Control", coverCacheControl(row.visibility, row.thumbnailHash, req.query.v));
    res.setHeader("ETag", etag);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.get("if-none-match") === etag) {
      res.status(304).end();
      return;
    }
    const bytes = await s().storage.open(w.rows[0]!.loc).getBlob(row.thumbnailHash, "preview");
    const mime = sniffCover(bytes);
    res.setHeader("Content-Type", mime === "image/png" || mime === "image/webp" ? mime : "application/octet-stream");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.status(200).end(Buffer.from(bytes));
  });

  // Replace the cover picture of a release (owner only; no republish). Raw PNG / WebP body, type by
  // magic bytes matching the Content-Type, size / dimension caps (cover.ts), its own per-user limit.
  // `?source=auto|view` only labels the audit entry.
  const coverLimiter = createRateLimiter({ capacity: 20, refillPerSec: 20 / 3600 });
  r.post(
    "/releases/:releaseId/cover",
    requireAuth,
    rateLimit(coverLimiter, (req) => [req.auth ? `cover:${req.auth.user.id}` : null]),
    express.raw({ type: [...RAW_IMAGE_BODY_TYPES], limit: RELEASE_COVER.maxBytes }),
    async (req, res) => {
      const a = auth(req);
      const row = await getReleaseRow(db, String(req.params.releaseId));
      const access = row ? await resolveWorldAccess(db, row.worldId, a.user.id) : null;
      if (!row || !access?.membership) throw NOT_FOUND();
      if (access.role !== "owner") throw new ApiError(403, "forbidden", "Only the world owner can change the cover.");
      if (row.unpublishedAt) throw new ApiError(409, "conflict", "This game is unpublished, so its cover can't be changed.");
      if (!Buffer.isBuffer(req.body)) throw new ApiError(415, "unsupportedMediaType", "Send the picture as the raw request body with Content-Type image/png or image/webp.");
      const bytes = new Uint8Array(req.body.buffer, req.body.byteOffset, req.body.byteLength);
      const img = checkCoverImage(bytes, req.get("content-type"));
      const w = await db.query<{ loc: string }>(`SELECT storage_disk_id AS loc FROM worlds WHERE id = $1`, [row.worldId]);
      const put = await s().storage.open(w.rows[0]!.loc).putBlob("preview", bytes, { mime: img.mime });
      await db.query(`UPDATE releases SET thumbnail_hash = $2, cover_updated_at = now() WHERE id = $1`, [row.id, put.hash]);
      const source = req.query.source === "auto" || req.query.source === "view" ? req.query.source : "upload";
      await audit(req, { action: "release.cover.updated", worldId: row.worldId, targetType: "release", targetId: row.id, details: { source, mime: img.mime, bytes: bytes.byteLength, width: img.width, height: img.height } });
      const out: ReleaseCoverResponse = { release: await dtoFor(db, (await getReleaseRow(db, row.id))!, a.user.id), cover: { thumbnail: { hash: put.hash, url: releaseCoverUrl(row.id, put.hash) }, mime: img.mime, bytes: bytes.byteLength, width: img.width, height: img.height } };
      res.json(out);
    },
  );

  r.get("/releases/:releaseId/state", requireAuth, async (req, res) => {
    const a = auth(req);
    const row = await visibleRelease(String(req.params.releaseId), a.user.id);
    const content = await loadReleaseContent(db, s().storage, row.id);
    if (!content) throw NOT_FOUND();
    const { state } = await loadWorldState(content.disk, content.manifest);
    const member = await db.query(`SELECT 1 FROM memberships WHERE world_id = $1 AND user_id = $2`, [row.worldId, a.user.id]);
    const remixAllowed = row.remix !== "none";
    const out: ReleaseStateResponse = {
      releaseId: row.id,
      worldId: row.worldId,
      revision: row.revision,
      title: row.title,
      readOnly: true,
      remixAllowed,
      canImport: remixAllowed || (member.rowCount ?? 0) > 0,
      scrubbed: content.scrubbed,
      state,
      terrainHeights: content.manifest.terrain.heights ?? null,
      assets: content.manifest.assets.filter((x) => x.kind !== "snapshot").map((x) => ({ hash: x.hash, kind: x.kind, bytes: x.bytes })),
    };
    res.json(out);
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
  // Signed out: public releases only, rate-limited per IP. Signed in: unchanged behaviour.
  r.get("/gallery", anonLimiter, async (req, res) => {
    const userId = req.auth?.user.id ?? null;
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
    if (ctx.services) await fillLooks(db, ctx.services.storage, page);
    const remixCounts = await remixCountOf(db, page.map((x) => x.id));
    const froms = new Map<string, ReleaseDto["remixedFrom"]>();
    for (const row of page) if (!froms.has(row.worldId)) froms.set(row.worldId, await remixedFromFor(db, row.worldId, userId));
    const cards: GalleryCardExtDto[] = page.map((row) => ({
      releaseId: row.id,
      title: row.title,
      creatorName: row.creatorName ?? "Someone",
      thumbnail: row.thumbnailHash ? { hash: row.thumbnailHash, url: releaseCoverUrl(row.id, row.thumbnailHash) } : null,
      look: lookOf(row.coverLook),
      playCount: Number(row.playCount),
      currentPlayers: currentPlayers(row),
      remixAllowed: row.remix !== "none",
      publishedAt: row.publishedAt.toISOString(),
      play: { ticketUrl: `/api/releases/${row.id}/room-ticket` },
      remixCount: remixCounts.get(row.id) ?? 0,
      remixedFrom: froms.get(row.worldId) ?? null,
    }));
    const last = page[page.length - 1];
    const out: GalleryPageExt = { cards, nextCursor: rows.rows.length > q.data.limit && last ? Buffer.from(`${last.publishedAt.toISOString()}|${last.id}`).toString("base64url") : null };
    res.json(out);
  });

  return r;
}
