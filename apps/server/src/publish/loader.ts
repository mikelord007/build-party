/**
 * Load what a release serves: the SCRUBBED release revision (`releases/<id>/revision.json`) for
 * releases published through `src/publish`, or — for legacy rows without a format — the pinned draft
 * revision they point at. Used by release party rooms and the asset gateway, so neither ever loads
 * the draft manifest of a scrubbed release.
 */
import type { WorldDisk } from "@buildparty/archil";
import type { RevisionManifest } from "@buildparty/protocol";
import type { Queryable } from "../db/db.js";
import type { DiskWorldStorage } from "../storage/disk-storage.js";

export interface ReleaseContent {
  releaseId: string;
  worldId: string;
  revision: number;
  revisionId: string;
  disk: WorldDisk;
  manifest: RevisionManifest;
  /** Hash of the manifest actually served (the scrubbed revision.json for scrubbed releases). */
  manifestHash: string;
  scrubbed: boolean;
}

export async function loadReleaseContent(db: Queryable, storage: DiskWorldStorage, releaseId: string): Promise<ReleaseContent | null> {
  const r = await db.query<{ worldId: string; revision: number; revisionId: string; diskId: string; format: string | null; scrubbedHash: string; draftHash: string | null }>(
    `SELECT r.world_id AS "worldId", r.revision, r.revision_id AS "revisionId", w.storage_disk_id AS "diskId", r.format,
            r.scrubbed_manifest_hash AS "scrubbedHash", v.manifest_hash AS "draftHash"
     FROM releases r JOIN worlds w ON w.id = r.world_id
     LEFT JOIN revisions v ON v.world_id = r.world_id AND v.id = r.revision_id
     WHERE r.id = $1 AND r.unpublished_at IS NULL AND w.deleted_at IS NULL`,
    [releaseId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const disk = storage.open(row.diskId);
  if (row.format === "scrubbed-v1") {
    const { manifest, manifestHash } = await disk.readReleaseRevision(releaseId);
    if (manifestHash !== row.scrubbedHash) throw new Error("release revision does not match the database");
    return { releaseId, worldId: row.worldId, revision: row.revision, revisionId: row.revisionId, disk, manifest, manifestHash, scrubbed: true };
  }
  if (!row.draftHash) return null;
  const { manifest, manifestHash } = await disk.readRevision(row.revisionId);
  if (manifestHash !== row.draftHash) throw new Error("release manifest does not match the database");
  return { releaseId, worldId: row.worldId, revision: row.revision, revisionId: row.revisionId, disk, manifest, manifestHash, scrubbed: false };
}
