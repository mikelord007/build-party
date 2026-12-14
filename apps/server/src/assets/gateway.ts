import type { BlobKind } from "@buildparty/archil";
import { type AssetKind, Id, type RevisionManifest } from "@buildparty/protocol";
import { type Request, type RequestHandler, Router } from "express";
import { loadSession } from "../auth/session.js";
import type { AppContext } from "../context.js";
import { createRateLimiter } from "../http/rate-limit.js";
import { resolveReleaseAccess, resolveWorldAccess } from "../worlds/authorize.js";
import { loadReleaseContent } from "../publish/loader.js"; // --- branching/publish

/**
 * Asset gateway: serves content-addressed blobs of a world revision.
 *
 *   GET /api/assets/:worldId/:branchId/:kind/:hash          draft head (members; link/public: anyone signed in)
 *   GET /api/assets/:worldId/:branchId/:kind/:hash?revision=N  a past revision N of that branch (same access as the head)
 *   GET /api/assets/releases/:releaseId/:kind/:hash          published release (release visibility rules)
 *
 * `:hash` is `sha256:<64 hex>` or the bare 64-hex digest. Only hashes reachable from the revision the
 * caller may see are served (O(1) lookup in a per-head / per-release allowed-hash index); anything
 * else — unknown hash, another world's hash, a private world for a stranger — is a 404 (never 403,
 * so existence does not leak). Responses are immutable: strong ETag = the hash, `Cache-Control:
 * private|public, max-age=31536000, immutable`, exact content type, `nosniff`. There is no listing.
 *
 * CDN option: because every URL names immutable content, public-release URLs can sit behind a CDN
 * as-is (cache key = full path, honour `Cache-Control: public`). Draft URLs are `private` and need
 * the session cookie, so a CDN must pass them through (or the gateway can later mint short-lived
 * signed URLs per hash for edge caching of drafts).
 */

// string[]: newer archil builds add kinds (e.g. "collision") that older dists lack.
const KIND_TO_BLOBS: Record<AssetKind, string[]> = {
  snapshot: ["object"],
  heightfield: ["terrain"],
  model: ["model", "animation"],
  texture: ["texture"],
  audio: ["audio"],
  behaviour: ["behaviour"],
  recipe: ["recipe"],
  thumbnail: ["preview"],
  prefab: ["object"],
  other: ["object", "collision", "terrain"],
};

const DEFAULT_MIME: Record<string, string> = {
  snapshot: "application/json",
  heightfield: "application/octet-stream",
  model: "model/gltf-binary",
  texture: "application/octet-stream",
  audio: "application/octet-stream",
  behaviour: "application/json",
  recipe: "application/json",
  thumbnail: "image/png",
  prefab: "application/json",
  other: "application/octet-stream",
};

const HASH = /^(?:sha256:)?([0-9a-f]{64})$/;

/** Media types a browser renders as a document or runs as script (HTML, XML/SVG, JavaScript...). */
const SCRIPTABLE_MIME = /html|xml|svg|javascript|ecmascript|^text\/(?!plain\b)|multipart/i;

interface Allowed {
  kind: AssetKind;
  mime: string;
}

type AllowedIndex = Map<string, Allowed>;

/** Allowed-hash index of a manifest: every snapshot doc, terrain blob and asset node. */
export function indexManifest(m: RevisionManifest): AllowedIndex {
  const idx: AllowedIndex = new Map();
  const put = (hash: string | null | undefined, kind: AssetKind, mime?: string) => {
    if (hash && !idx.has(hash)) idx.set(hash, { kind, mime: mime ?? DEFAULT_MIME[kind] ?? "application/octet-stream" });
  };
  for (const c of m.snapshots.entities) put(c.hash, "snapshot");
  put(m.snapshots.environment, "snapshot");
  put(m.snapshots.rules, "snapshot");
  put(m.snapshots.meta, "snapshot");
  put(m.terrain.descriptor, "snapshot");
  put(m.terrain.heights, "heightfield");
  for (const a of m.assets) put(a.hash, a.kind, a.mime);
  return idx;
}

class IndexCache {
  private readonly map = new Map<string, AllowedIndex>();
  constructor(private readonly max = 64) {}
  get(key: string): AllowedIndex | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, v: AllowedIndex): void {
    this.map.set(key, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
}

export function assetRoutes(ctx: AppContext): Router {
  const r = Router();
  const cache = new IndexCache();
  const releaseIndex = new Map<string, { idx: AllowedIndex; diskId: string }>(); // --- branching/publish
  const limiter = createRateLimiter({ capacity: 600, refillPerSec: 200 });

  const notFound = (res: Parameters<RequestHandler>[1]) => {
    res.status(404).setHeader("Cache-Control", "no-store");
    res.json({ error: { code: "notFound", message: "No such asset." } });
  };

  const rateLimited: RequestHandler = (req, res, next) => {
    const key = req.auth ? `user:${req.auth.user.id}` : `ip:${req.ip}`;
    const wait = limiter.take(key);
    if (wait > 0) {
      res.status(429).setHeader("Retry-After", String(wait));
      res.setHeader("Cache-Control", "no-store");
      res.json({ error: { code: "rateLimited", message: "Too many asset requests." } });
      return;
    }
    next();
  };

  /** Index for a manifest id (verified against the database hash), cached by manifest hash. */
  const indexFor = async (diskId: string, revisionId: string, manifestHash: string): Promise<AllowedIndex | null> => {
    const hit = cache.get(manifestHash);
    if (hit) return hit;
    const services = ctx.services;
    if (!services) return null;
    const { manifest, manifestHash: actual } = await services.storage.open(diskId).readRevision(revisionId);
    if (actual !== manifestHash) {
      ctx.logger.error("manifest hash mismatch in asset gateway", { revisionId });
      return null;
    }
    const idx = indexManifest(manifest);
    cache.set(manifestHash, idx);
    return idx;
  };

  const serve = async (req: Request, res: Parameters<RequestHandler>[1], diskId: string, idx: AllowedIndex, publicCache: boolean) => {
    const kind = String(req.params.kind) as AssetKind;
    const m = HASH.exec(String(req.params.hash));
    const services = ctx.services;
    if (!m || !services) return notFound(res);
    const hash = `sha256:${m[1]}`;
    const allowed = idx.get(hash);
    if (!allowed || allowed.kind !== kind) return notFound(res);
    const etag = `"${hash}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", `${publicCache ? "public" : "private"}, max-age=31536000, immutable`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    // User content must never run as a page on the app origin: types a browser would execute or
    // render as a document are served as opaque bytes, and the response is a sandboxed, script-less
    // document if opened directly (the CSP does not affect fetch/img/GLB loading by the web app).
    res.setHeader("Content-Type", SCRIPTABLE_MIME.test(allowed.mime) ? "application/octet-stream" : allowed.mime);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Vary", "Cookie, Authorization");
    if (req.headers["if-none-match"] === etag) {
      res.status(304).end();
      return;
    }
    const disk = services.storage.open(diskId);
    for (const blobKind of KIND_TO_BLOBS[kind] ?? []) {
      try {
        const bytes = await disk.getBlob(hash, blobKind as BlobKind);
        res.setHeader("Content-Length", String(bytes.byteLength));
        res.status(200).end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        return;
      } catch {
        /* try the next blob kind */
      }
    }
    res.removeHeader("ETag");
    notFound(res);
  };

  r.use(loadSession(ctx.db, ctx.config));
  r.use(rateLimited);

  r.get("/releases/:releaseId/:kind/:hash", async (req, res, next) => {
    try {
      if (!req.auth) return notFound(res);
      const access = await resolveReleaseAccess(ctx.db, String(req.params.releaseId), req.auth.user.id);
      if (!access) return notFound(res);
      // --- branching/publish: only hashes reachable from the release's SCRUBBED revision are served.
      if (!ctx.services) return notFound(res);
      const releaseId = String(req.params.releaseId);
      let entry = releaseIndex.get(releaseId);
      if (!entry) {
        const content = await loadReleaseContent(ctx.db, ctx.services.storage, releaseId);
        if (!content) return notFound(res);
        const ref = content.disk.ref;
        entry = { idx: indexManifest(content.manifest), diskId: ref.branch ? `${ref.diskId}@${ref.branch}` : ref.diskId };
        releaseIndex.set(releaseId, entry); // releases are immutable; access is re-checked per request
        if (releaseIndex.size > 256) releaseIndex.delete(releaseIndex.keys().next().value as string);
      }
      await serve(req, res, entry.diskId, entry.idx, access.release.visibility === "public");
      // --- end branching/publish
    } catch (err) {
      next(err);
    }
  });

  r.get("/:worldId/:branchId/:kind/:hash", async (req, res, next) => {
    try {
      if (!req.auth || !ctx.services) return notFound(res);
      const worldId = String(req.params.worldId);
      const branchId = String(req.params.branchId);
      if (!Id.safeParse(branchId).success) return notFound(res);
      const access = await resolveWorldAccess(ctx.db, worldId, req.auth.user.id);
      if (!access) return notFound(res);
      const diskId = access.world.storageDiskId;
      // A past revision the caller may read (same access rule as the draft head): its manifest's index.
      if (req.query.revision !== undefined) {
        const raw = String(req.query.revision);
        if (!/^[1-9][0-9]{0,8}$/.test(raw)) return notFound(res);
        const rv = await ctx.db.query<{ id: string; manifestHash: string }>(
          `SELECT id, manifest_hash AS "manifestHash" FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`,
          [worldId, branchId, Number(raw)],
        );
        const row = rv.rows[0];
        const past = row ? await indexFor(diskId, row.id, row.manifestHash) : null;
        if (!past) return notFound(res);
        return await serve(req, res, diskId, past, false);
      }
      // Live branch: O(1) index from the commit service's head; otherwise the DB head's manifest.
      const host = ctx.services.registry.get(worldId, branchId);
      let idx: AllowedIndex | null = null;
      if (host) {
        const head = host.service.head;
        if (head.manifestHash) {
          idx = cache.get(head.manifestHash) ?? null;
          if (!idx) {
            idx = new Map(host.service.headBlobs().map((b) => [b.hash, { kind: b.kind, mime: DEFAULT_MIME[b.kind] ?? "application/octet-stream" }]));
            for (const a of host.service.headAssets()) idx.set(a.hash, { kind: a.kind, mime: a.mime });
            cache.set(head.manifestHash, idx);
          }
        }
      } else {
        const b = await ctx.db.query<{ revisionId: string | null; manifestHash: string | null }>(
          `SELECT head_revision_id AS "revisionId", head_manifest_hash AS "manifestHash" FROM world_branches WHERE world_id = $1 AND id = $2`,
          [worldId, branchId],
        );
        const head = b.rows[0];
        if (head?.revisionId && head.manifestHash) idx = await indexFor(diskId, head.revisionId, head.manifestHash);
      }
      if (!idx) return notFound(res);
      await serve(req, res, diskId, idx, false);
    } catch (err) {
      next(err);
    }
  });

  r.use((_req, res) => notFound(res));
  return r;
}
