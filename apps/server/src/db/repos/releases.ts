import type { RemixPermission, Visibility } from "@buildparty/protocol";
import type { Queryable } from "../db.js";

export interface ReleaseRow {
  id: string;
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  visibility: Visibility;
  remix: RemixPermission;
  title: string;
  scrubbedManifestHash: string;
  publishedAt: Date;
  unpublishedAt: Date | null;
}

const COLS = `id, world_id AS "worldId", branch_id AS "branchId", revision, revision_id AS "revisionId", visibility, remix, title,
  scrubbed_manifest_hash AS "scrubbedManifestHash", published_at AS "publishedAt", unpublished_at AS "unpublishedAt"`;

export async function insertRelease(
  q: Queryable,
  r: {
    id: string;
    worldId: string;
    branchId: string;
    revision: number;
    revisionId: string;
    visibility: Visibility;
    remix: RemixPermission;
    scrubbedManifestHash: string;
    title: string;
    description?: string;
    publishedBy: string;
  },
): Promise<ReleaseRow> {
  const res = await q.query<ReleaseRow>(
    `INSERT INTO releases (id, world_id, branch_id, revision, revision_id, visibility, remix, scrubbed_manifest_hash, title, description, published_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLS}`,
    [r.id, r.worldId, r.branchId, r.revision, r.revisionId, r.visibility, r.remix, r.scrubbedManifestHash, r.title, r.description ?? "", r.publishedBy],
  );
  return res.rows[0]!;
}

/** A live (not unpublished) release. */
export async function getLiveRelease(q: Queryable, id: string): Promise<ReleaseRow | null> {
  const res = await q.query<ReleaseRow>(`SELECT ${COLS} FROM releases WHERE id = $1 AND unpublished_at IS NULL`, [id]);
  return res.rows[0] ?? null;
}
