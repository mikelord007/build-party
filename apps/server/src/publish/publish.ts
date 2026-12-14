/**
 * Publish: pin a revision and write an immutable, scrubbed release under `releases/<releaseId>/`
 * on the world disk. A new publish is a new release; older releases stay playable until
 * unpublished. Remix of someone else's release copies ONLY the release files into a NEW disk owned
 * by the remixer (never a branch or mount of the source disk).
 */
import { type CoverLook, coverLookOf, createId, releaseCoverUrl, type ReleaseManifest, type RevisionManifest } from "@buildparty/protocol";
import type { ForkResultDto, PublishBody, ReleaseDto } from "@buildparty/protocol";
import { WorldDisk } from "@buildparty/archil";
import type { Db, Queryable } from "../db/db.js";
import type { WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { WorldServices } from "../services.js";
import { type BranchingLimits, capExceeded, countToday, storageOf, withHost } from "../branching/common.js";
import { createDerivedWorld, forkWorld, forksToday } from "../branching/fork.js";
import { createNamedSave } from "../branching/saves.js";
import { unlistedRefs } from "../commit/graph.js";
import { loadWorldState } from "../world/codec.js";
import { scanForNeedles, scrubRevision } from "./scrub.js";

export interface ReleaseRowFull {
  id: string;
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  visibility: "private" | "link" | "public";
  remix: "none" | "withAttribution" | "open";
  title: string;
  description: string;
  thumbnailHash: string | null;
  playCount: string;
  publishedBy: string | null;
  publishedAt: Date;
  unpublishedAt: Date | null;
  format: string | null;
  scrubbedManifestHash: string;
  creatorName: string | null;
  fileCount: number | null;
  totalBytes: string | null;
  /** Designed-fallback look (releases.cover_look); null until computed (see cover.ts). */
  coverLook: unknown;
}

export const RELEASE_COLS = `r.id, r.world_id AS "worldId", r.branch_id AS "branchId", r.revision, r.revision_id AS "revisionId", r.visibility, r.remix, r.title, r.description,
  r.thumbnail_hash AS "thumbnailHash", r.play_count AS "playCount", r.published_by AS "publishedBy", r.published_at AS "publishedAt", r.unpublished_at AS "unpublishedAt",
  r.format, r.scrubbed_manifest_hash AS "scrubbedManifestHash", r.creator_name AS "creatorName", r.file_count AS "fileCount", r.total_bytes AS "totalBytes", r.cover_look AS "coverLook"`;

export async function getReleaseRow(q: Queryable, releaseId: string): Promise<ReleaseRowFull | null> {
  const r = await q.query<ReleaseRowFull>(`SELECT ${RELEASE_COLS} FROM releases r JOIN worlds w ON w.id = r.world_id WHERE r.id = $1 AND w.deleted_at IS NULL`, [releaseId]);
  return r.rows[0] ?? null;
}

export function releaseDto(r: ReleaseRowFull, extra: { currentPlayers: number; remixCount: number; remixedFrom: ReleaseDto["remixedFrom"] }): ReleaseDto {
  return {
    releaseId: r.id,
    worldId: r.worldId,
    revision: r.revision,
    title: r.title,
    description: r.description,
    visibility: r.visibility,
    remixAllowed: r.remix !== "none",
    creatorName: r.creatorName ?? "Someone",
    thumbnail: r.thumbnailHash ? { hash: r.thumbnailHash, url: releaseCoverUrl(r.id, r.thumbnailHash) } : null,
    look: lookOf(r.coverLook),
    playCount: Number(r.playCount),
    currentPlayers: extra.currentPlayers,
    remixCount: extra.remixCount,
    publishedAt: r.publishedAt.toISOString(),
    unpublishedAt: r.unpublishedAt ? r.unpublishedAt.toISOString() : null,
    remixedFrom: extra.remixedFrom,
    manifestHash: r.scrubbedManifestHash,
    files: r.fileCount ?? 0,
    bytes: Number(r.totalBytes ?? 0),
  };
}

/** A stored cover look, if it is one (older rows are null until computed). */
export function lookOf(raw: unknown): CoverLook | null {
  return raw && typeof raw === "object" && (raw as { v?: unknown }).v === 1 ? (raw as CoverLook) : null;
}

/**
 * Graph check of a release revision: every blob the decoded state references must be listed by
 * the release manifest AND present on `disk` (so the release plays from its files alone).
 */
export async function verifyReleaseGraph(disk: WorldDisk, manifest: RevisionManifest, out?: { look?: CoverLook }): Promise<string[]> {
  const errors: string[] = [];
  try {
    const { state } = await loadWorldState(disk, manifest);
    for (const r of unlistedRefs(manifest, state)) errors.push(`${r.entityId ?? "world"} ${r.field} references ${r.hash}, which the release does not list`);
    if (out) {
      try {
        out.look = coverLookOf(state);
      } catch {
        /* the look is decoration; a release without one gets it computed on a later read */
      }
    }
  } catch (err) {
    errors.push(`state: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const ref of WorldDisk.manifestRefs(manifest)) {
    if (!(await disk.statBlob(ref.hash, ref.kinds))) errors.push(`missing blob ${ref.hash} (${ref.from})`);
  }
  return errors;
}

/** Private ids and texts of a world (needles for the scrub and the final byte scan). */
async function privateMaterial(db: Queryable, worldId: string): Promise<{ ids: Set<string>; texts: Set<string> }> {
  const ids = new Set<string>();
  const texts = new Set<string>();
  const add = (set: Set<string>, rows: { v: string | null }[], min: number) => rows.forEach((r) => r.v && r.v.length >= min && set.add(r.v));
  add(ids, (await db.query<{ v: string }>(`SELECT user_id AS v FROM memberships WHERE world_id = $1`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT DISTINCT author_id AS v FROM revisions WHERE world_id = $1 AND author_id IS NOT NULL`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT DISTINCT author_id AS v FROM operations WHERE world_id = $1 AND author_id IS NOT NULL`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT operation_id AS v FROM operations WHERE world_id = $1`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT job_id AS v FROM jobs WHERE world_id = $1 UNION SELECT DISTINCT creator_id FROM jobs WHERE world_id = $1`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT id AS v FROM invites WHERE world_id = $1`, [worldId])).rows, 3);
  add(ids, (await db.query<{ v: string }>(`SELECT id AS v FROM chat_messages WHERE world_id = $1`, [worldId])).rows, 3);
  add(texts, (await db.query<{ v: string }>(`SELECT body AS v FROM chat_messages WHERE world_id = $1`, [worldId])).rows, 12);
  add(texts, (await db.query<{ v: string }>(`SELECT summary AS v FROM agent_memory WHERE world_id = $1`, [worldId])).rows, 12);
  add(texts, (await db.query<{ v: string }>(`SELECT note AS v FROM checkpoints WHERE world_id = $1 AND note IS NOT NULL`, [worldId])).rows, 12);
  add(texts, (await db.query<{ v: string }>(`SELECT record->>'prompt' AS v FROM jobs WHERE world_id = $1`, [worldId])).rows, 12);
  add(texts, (await db.query<{ v: string }>(`SELECT created_from_prompt AS v FROM worlds WHERE id = $1`, [worldId])).rows, 12);
  return { ids, texts };
}

export async function publishRelease(db: Db, s: WorldServices, limits: BranchingLimits, scrubKey: Buffer, input: { world: WorldRow; branchId: string; body: PublishBody; userId: string }): Promise<{ row: ReleaseRowFull; timings: Record<string, number>; rewritten: number; scanned: number }> {
  const t: Record<string, number> = {};
  const t0 = performance.now();
  const lap = (k: string, since: number) => (t[k] = Math.round(performance.now() - since));
  const n = await countToday(db, `SELECT count(*)::int AS n FROM releases WHERE published_by = $1 AND published_at > now() - interval '1 day'`, [input.userId]);
  if (n >= limits.publishesPerDay) throw capExceeded("publications", limits.publishesPerDay);
  const { world, branchId, body } = input;
  // 1. Pin the revision (head after draining the writer, or the requested one).
  let pinned: { revision: number; revisionId: string; manifestHash: string };
  if (body.revision === undefined) {
    pinned = await withHost(s, world.id, branchId, async (h) => {
      const head = h.service.head;
      if (!head.revisionId || !head.manifestHash) throw new ApiError(409, "conflict", "This world has no saved version yet.");
      return { revision: head.revision, revisionId: head.revisionId, manifestHash: head.manifestHash };
    });
  } else {
    const r = await db.query<{ id: string; h: string }>(`SELECT id, manifest_hash AS h FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branchId, body.revision]);
    if (!r.rows[0]) throw new ApiError(404, "revisionNotFound", "That version does not exist.");
    pinned = { revision: body.revision, revisionId: r.rows[0].id, manifestHash: r.rows[0].h };
  }
  const disk = s.storage.open(world.storageDiskId);
  const { manifest: draft, manifestHash } = await disk.readRevision(pinned.revisionId);
  if (manifestHash !== pinned.manifestHash) throw new ApiError(500, "integrityError", "The stored version does not match its recorded hash.");
  lap("pin", t0);
  // Cover: must be a preview blob of THIS world's disk. Checked before the scrub writes anything, so
  // a refused publish leaves no orphan release files behind.
  let thumbnail: string | null = body.thumbnail ?? null;
  if (!thumbnail) {
    const th = await db.query<{ h: string | null }>(`SELECT thumbnail_hash AS h FROM revisions WHERE world_id = $1 AND branch_id = $2 AND number = $3`, [world.id, branchId, pinned.revision]);
    thumbnail = th.rows[0]?.h ?? null;
  }
  if (thumbnail && !(await disk.hasBlob(thumbnail, "preview"))) throw new ApiError(400, "invalidRequest", "Unknown thumbnail (upload it to a version first).");

  // 2. Scrub.
  const releaseId = createId("release");
  const t1 = performance.now();
  const material = await privateMaterial(db, world.id);
  const scrubbed = await scrubRevision(disk, draft, { releaseId, key: scrubKey, dbIds: material.ids });
  lap("scrub", t1);

  // 3. Release files: scrubbed revision, then the public manifest.
  const t2 = performance.now();
  const graphOut: { look?: CoverLook } = {};
  const graphErrors = await verifyReleaseGraph(disk, scrubbed.manifest, graphOut);
  if (graphErrors.length) throw new ApiError(409, "conflict", "This version is incomplete (some objects reference files it does not carry) and cannot be published.", { errors: graphErrors.slice(0, 10) });
  const rev = await disk.writeReleaseRevision(releaseId, scrubbed.manifest);
  const owner = await db.query<{ n: string }>(`SELECT display_name AS n FROM users WHERE id = $1`, [world.ownerId]);
  const ownerName = owner.rows[0]?.n ?? "Someone";
  const creators: ReleaseManifest["creators"] = [{ displayName: ownerName.slice(0, 40), role: "owner" }];
  for (const c of draft.authorship) {
    if (c.userId === world.ownerId || creators.length >= 16) continue;
    if (!creators.some((x) => x.displayName === c.displayName)) creators.push({ displayName: c.displayName.slice(0, 40), role: "builder" });
  }
  const lin = await db.query<{ kind: "fork" | "remix"; w: string; b: string; rev: number; rid: string | null; rel: string | null; at: Date }>(
    `SELECT kind, source_world_id AS w, source_branch_id AS b, source_revision AS rev, source_revision_id AS rid, source_release_id AS rel, created_at AS at FROM lineage WHERE child_world_id = $1 AND child_branch_id = $2`,
    [world.id, branchId],
  );
  const l = lin.rows[0];
  // Only public lineage (remix of a release) is named in a release; a fork's private parent is not.
  const lineage: ReleaseManifest["lineage"] = l && l.rel && l.rid ? { kind: l.kind, source: { worldId: l.w, branchId: l.b, revision: l.rev, revisionId: l.rid, releaseId: l.rel }, createdAt: l.at.toISOString() } : null;
  const releaseManifest: ReleaseManifest = {
    schemaVersion: 1,
    kind: "release",
    releaseId,
    worldId: world.id,
    revisionId: scrubbed.manifest.revisionId,
    revision: scrubbed.manifest.revision,
    title: body.title,
    description: body.description,
    visibility: body.visibility,
    remix: body.remixAllowed ? "withAttribution" : "none",
    creators,
    thumbnail,
    lineage,
    publishedAt: new Date().toISOString(),
  };
  const rel = await disk.writeScrubbedRelease(releaseManifest);
  lap("write", t2);

  // 4. Final scan of every exported byte.
  const t3 = performance.now();
  const files = await disk.exportScrubbedRelease(releaseId);
  const blobs = await Promise.all(files.map(async (f) => ({ key: f.key, bytes: f.role === "blob" ? await disk.getBlob(f.hash, f.kind) : await disk.storage.read(disk.ref, f.key) })));
  const hits = scanForNeedles(blobs, [...scrubbed.privateIds, ...material.ids, ...material.texts]);
  lap("scan", t3);
  if (hits.length) {
    throw new ApiError(409, "conflict", "This version contains private data that cannot be published (for example a prompt or note copied into an object name).", { files: [...new Set(hits.map((h) => h.key))].slice(0, 10) });
  }
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  await db.tx(async (c) => {
    await c.query(
      `INSERT INTO releases (id, world_id, branch_id, revision, revision_id, visibility, remix, scrubbed_manifest_hash, title, description, thumbnail_hash, published_by,
                             format, release_manifest_hash, creator_name, file_count, total_bytes, storage_locator, cover_look)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'scrubbed-v1', $13, $14, $15, $16, $17, $18)`,
      [releaseId, world.id, branchId, pinned.revision, pinned.revisionId, body.visibility, releaseManifest.remix, rev.hash, body.title, body.description, thumbnail, input.userId, rel.hash, ownerName.slice(0, 40), files.length, totalBytes, world.storageDiskId, graphOut.look ? JSON.stringify(graphOut.look) : null],
    );
  });
  t.total = Math.round(performance.now() - t0);
  return { row: (await getReleaseRow(db, releaseId))!, timings: t, rewritten: scrubbed.rewritten, scanned: blobs.length };
}

/**
 * Remix a release into a new world owned by `userId`.
 * - Members (owner / builder) of the source world: a disk BRANCH (same trust domain) via a fork
 *   of the release's revision.
 * - Everyone else: a NEW managed disk receiving only the scrubbed release files.
 */
export async function remixRelease(db: Db, s: WorldServices, limits: BranchingLimits, input: { release: ReleaseRowFull; userId: string; title?: string | undefined }): Promise<ForkResultDto> {
  const { release } = input;
  if ((await forksToday(db, input.userId)) >= limits.forksPerDay) throw capExceeded("forks", limits.forksPerDay);
  const src = await db.query<WorldRow>(
    `SELECT w.id, w.title, w.description, w.owner_id AS "ownerId", w.visibility, w.created_from_prompt AS "createdFromPrompt", w.start_empty AS "startEmpty", w.terrain,
            w.default_branch_id AS "defaultBranchId", w.storage_provider AS "storageProvider", w.storage_disk_id AS "storageDiskId", w.storage_region AS "storageRegion",
            w.created_at AS "createdAt", w.updated_at AS "updatedAt"
     FROM worlds w WHERE w.id = $1 AND w.deleted_at IS NULL`,
    [release.worldId],
  );
  const world = src.rows[0];
  if (!world) throw new ApiError(404, "releaseNotFound", "This game does not exist.");
  const m = await db.query<{ role: string }>(`SELECT role FROM memberships WHERE world_id = $1 AND user_id = $2`, [world.id, input.userId]);
  const role = m.rows[0]?.role;
  const title = (input.title ?? `${release.title} (remix)`).slice(0, 80);
  if (role === "owner" || role === "builder") {
    const save = await createNamedSave(db, s, { world, branchId: release.branchId, revision: release.revision, label: `Remix of release ${release.title}`.slice(0, 80), userId: input.userId, via: "manual", kind: "checkpoint" });
    const forked = await forkWorld(db, s, limits, { source: world, branchId: release.branchId, saveId: save.row.id, title, userId: input.userId });
    await db.query(`UPDATE lineage SET kind = 'remix', source_release_id = $2 WHERE child_world_id = $1`, [forked.worldId, release.id]);
    return { ...forked, kind: "remix", source: { ...forked.source, releaseId: release.id } };
  }
  if (release.remix === "none") throw new ApiError(403, "forbidden", "This game does not allow remixing.");
  if (release.format !== "scrubbed-v1") throw new ApiError(409, "conflict", "This release predates remixing; ask the creator to publish again.");

  const t: Record<string, number> = {};
  const mark = async <T>(k: string, f: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await f();
    } finally {
      t[k] = Math.round(performance.now() - t0);
    }
  };
  const sourceDisk = s.storage.open(world.storageDiskId);
  const worldId = createId("world");
  const locator = await mark("diskCreate", () => s.storage.createWorldDisk({ worldId, ownerId: input.userId }));
  try {
    const target = s.storage.open(locator.diskId);
    const copy = await mark("copyReleaseFiles", () => sourceDisk.copyScrubbedReleaseTo(target, release.id));
    const { manifest: base } = await target.readReleaseRevision(release.id);
    // The copy must be playable from the release files alone (no reach-back to the source disk).
    const missing = await mark("verifyGraph", () => verifyReleaseGraph(target, base));
    if (missing.length) throw new ApiError(500, "integrityError", "The release copy is incomplete.", { errors: missing.slice(0, 10) });
    const attribution: RevisionManifest["attribution"] = [...base.attribution, { worldId: release.worldId, title: release.title.slice(0, 80), authorName: (release.creatorName ?? "Someone").slice(0, 40) }];
    const adopted = await mark("adopt", () =>
      createDerivedWorld(db, {
        worldId,
        title,
        description: "",
        ownerId: input.userId,
        disk: target,
        storage: { provider: locator.provider, locator: locator.diskId, region: locator.region },
        base,
        knownHashes: WorldDisk.manifestRefs(base).map((r) => r.hash),
        attribution,
        authorship: [],
        lineage: { kind: "remix", sourceWorldId: release.worldId, sourceBranchId: release.branchId, sourceRevision: release.revision, sourceRevisionId: release.revisionId, sourceReleaseId: release.id, sourceCheckpointId: null, storageMode: "copy" },
        label: `Remixed from "${release.title}"`,
        timings: t,
      }),
    );
    void copy;
    return {
      worldId,
      branchId: "main",
      revision: adopted.revision,
      revisionId: adopted.revisionId,
      manifestHash: adopted.manifestHash,
      kind: "remix",
      storage: { provider: storageOf(world).provider, mode: "copy", branch: null },
      source: { worldId: release.worldId, branchId: release.branchId, revision: release.revision, revisionId: release.revisionId, checkpointId: null, releaseId: release.id },
      timings: t,
    };
  } catch (err) {
    await db.query(`DELETE FROM worlds WHERE id = $1`, [worldId]).catch(() => undefined);
    await s.storage.deleteWorldDisk(locator).catch(() => undefined);
    throw err;
  }
}
