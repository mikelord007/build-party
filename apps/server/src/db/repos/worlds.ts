import type { Role, Visibility } from "@buildparty/protocol";
import type { Queryable } from "../db.js";

export interface WorldRow {
  id: string;
  title: string;
  description: string;
  ownerId: string;
  visibility: Visibility;
  createdFromPrompt: string | null;
  startEmpty: boolean;
  terrain: unknown;
  defaultBranchId: string;
  storageProvider: string;
  storageDiskId: string;
  storageRegion: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BranchRow {
  worldId: string;
  id: string;
  name: string;
  headRevision: number;
  headRevisionId: string | null;
  headManifestHash: string | null;
  sourceBranchId: string | null;
  sourceRevision: number | null;
  createdAt: Date;
}

export interface MembershipRow {
  worldId: string;
  userId: string;
  role: Role;
  createdAt: Date;
}

const WORLD_COLS = `w.id, w.title, w.description, w.owner_id AS "ownerId", w.visibility, w.created_from_prompt AS "createdFromPrompt",
  w.start_empty AS "startEmpty", w.terrain, w.default_branch_id AS "defaultBranchId", w.storage_provider AS "storageProvider",
  w.storage_disk_id AS "storageDiskId", w.storage_region AS "storageRegion", w.created_at AS "createdAt", w.updated_at AS "updatedAt"`;

const BRANCH_COLS = `b.world_id AS "worldId", b.id, b.name, b.head_revision AS "headRevision", b.head_revision_id AS "headRevisionId",
  b.head_manifest_hash AS "headManifestHash", b.source_branch_id AS "sourceBranchId", b.source_revision AS "sourceRevision", b.created_at AS "createdAt"`;

export async function insertWorld(
  q: Queryable,
  w: {
    id: string;
    title: string;
    description: string;
    ownerId: string;
    createdFromPrompt: string | null;
    startEmpty: boolean;
    terrain: unknown;
    storage: { provider: string; diskId: string; region: string | null };
  },
): Promise<void> {
  await q.query(
    `INSERT INTO worlds (id, title, description, owner_id, created_from_prompt, start_empty, terrain, storage_provider, storage_disk_id, storage_region)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [w.id, w.title, w.description, w.ownerId, w.createdFromPrompt, w.startEmpty, w.terrain === undefined ? null : JSON.stringify(w.terrain), w.storage.provider, w.storage.diskId, w.storage.region],
  );
}

export async function insertBranch(q: Queryable, b: { worldId: string; id: string; name: string; createdBy: string }): Promise<void> {
  await q.query(`INSERT INTO world_branches (world_id, id, name, created_by) VALUES ($1, $2, $3, $4)`, [b.worldId, b.id, b.name, b.createdBy]);
}

export async function getWorld(q: Queryable, id: string): Promise<WorldRow | null> {
  const r = await q.query<WorldRow>(`SELECT ${WORLD_COLS} FROM worlds w WHERE w.id = $1 AND w.deleted_at IS NULL`, [id]);
  return r.rows[0] ?? null;
}

export async function listBranches(q: Queryable, worldId: string): Promise<BranchRow[]> {
  const r = await q.query<BranchRow>(`SELECT ${BRANCH_COLS} FROM world_branches b WHERE b.world_id = $1 AND b.archived_at IS NULL ORDER BY b.created_at`, [worldId]);
  return r.rows;
}

export async function getBranch(q: Queryable, worldId: string, branchId: string): Promise<BranchRow | null> {
  const r = await q.query<BranchRow>(`SELECT ${BRANCH_COLS} FROM world_branches b WHERE b.world_id = $1 AND b.id = $2 AND b.archived_at IS NULL`, [worldId, branchId]);
  return r.rows[0] ?? null;
}

export interface RecentWorld {
  worldId: string;
  title: string;
  role: Role;
  visibility: Visibility;
  ownerName: string;
  headRevision: number;
  lastOpenedAt: Date | null;
  updatedAt: Date;
  /** Default branch and its newest revision thumbnail (null when none was ever set). */
  defaultBranchId: string;
  thumbnailRevision: number | null;
  thumbnailHash: string | null;
}

export async function listWorldsForUser(q: Queryable, userId: string, limit = 50): Promise<RecentWorld[]> {
  const r = await q.query<RecentWorld>(
    `SELECT w.id AS "worldId", w.title, m.role, w.visibility, o.display_name AS "ownerName",
            COALESCE(b.head_revision, 0) AS "headRevision", m.last_opened_at AS "lastOpenedAt", w.updated_at AS "updatedAt",
            w.default_branch_id AS "defaultBranchId", t.number AS "thumbnailRevision", t.thumbnail_hash AS "thumbnailHash"
     FROM memberships m
     JOIN worlds w ON w.id = m.world_id AND w.deleted_at IS NULL
     JOIN users o ON o.id = w.owner_id
     LEFT JOIN world_branches b ON b.world_id = w.id AND b.id = w.default_branch_id
     LEFT JOIN LATERAL (
       SELECT rv.number, rv.thumbnail_hash FROM revisions rv
       WHERE rv.world_id = w.id AND rv.branch_id = w.default_branch_id AND rv.thumbnail_hash IS NOT NULL
       ORDER BY rv.number DESC LIMIT 1
     ) t ON true
     WHERE m.user_id = $1
     ORDER BY GREATEST(COALESCE(m.last_opened_at, m.created_at), w.updated_at) DESC
     LIMIT $2`,
    [userId, limit],
  );
  return r.rows;
}

export async function updateWorld(q: Queryable, id: string, patch: { title?: string; description?: string; visibility?: Visibility }): Promise<WorldRow | null> {
  const r = await q.query<WorldRow>(
    `UPDATE worlds w SET title = COALESCE($2, title), description = COALESCE($3, description), visibility = COALESCE($4, visibility), updated_at = now()
     WHERE w.id = $1 AND w.deleted_at IS NULL RETURNING ${WORLD_COLS}`,
    [id, patch.title ?? null, patch.description ?? null, patch.visibility ?? null],
  );
  return r.rows[0] ?? null;
}

/** Soft delete: the world disappears for everyone; invites stop working; releases are unpublished. */
export async function softDeleteWorld(q: Queryable, id: string): Promise<void> {
  await q.query(`UPDATE worlds SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
  await q.query(`UPDATE invites SET revoked_at = now() WHERE world_id = $1 AND revoked_at IS NULL`, [id]);
  await q.query(`UPDATE releases SET unpublished_at = now() WHERE world_id = $1 AND unpublished_at IS NULL`, [id]);
}

// ---------------------------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------------------------

export async function getMembership(q: Queryable, worldId: string, userId: string, forUpdate = false): Promise<MembershipRow | null> {
  const r = await q.query<MembershipRow>(
    `SELECT world_id AS "worldId", user_id AS "userId", role, created_at AS "createdAt" FROM memberships WHERE world_id = $1 AND user_id = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [worldId, userId],
  );
  return r.rows[0] ?? null;
}

export async function insertMembership(q: Queryable, m: { worldId: string; userId: string; role: Role; grantedBy: string | null; viaInviteId?: string | null }): Promise<void> {
  await q.query(`INSERT INTO memberships (world_id, user_id, role, granted_by, via_invite_id) VALUES ($1, $2, $3, $4, $5)`, [
    m.worldId,
    m.userId,
    m.role,
    m.grantedBy,
    m.viaInviteId ?? null,
  ]);
}

export async function setMemberRole(q: Queryable, worldId: string, userId: string, role: Role, grantedBy: string | null, viaInviteId: string | null = null): Promise<void> {
  await q.query(
    `UPDATE memberships SET role = $3, granted_by = $4, via_invite_id = COALESCE($5, via_invite_id), updated_at = now() WHERE world_id = $1 AND user_id = $2`,
    [worldId, userId, role, grantedBy, viaInviteId],
  );
}

export async function deleteMembership(q: Queryable, worldId: string, userId: string): Promise<boolean> {
  const r = await q.query(`DELETE FROM memberships WHERE world_id = $1 AND user_id = $2 AND role <> 'owner'`, [worldId, userId]);
  return (r.rowCount ?? 0) > 0;
}

export async function touchMembershipOpened(q: Queryable, worldId: string, userId: string): Promise<void> {
  await q.query(`UPDATE memberships SET last_opened_at = now() WHERE world_id = $1 AND user_id = $2`, [worldId, userId]);
}

export interface MemberView {
  userId: string;
  displayName: string;
  avatarColour: string;
  role: Role;
  joinedAt: Date;
}

export async function listMembers(q: Queryable, worldId: string): Promise<MemberView[]> {
  const r = await q.query<MemberView>(
    `SELECT u.id AS "userId", u.display_name AS "displayName", u.avatar_colour AS "avatarColour", m.role, m.created_at AS "joinedAt"
     FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.world_id = $1
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'builder' THEN 1 WHEN 'player' THEN 2 ELSE 3 END, m.created_at`,
    [worldId],
  );
  return r.rows;
}

/** Demote the current owner to builder and promote `newOwnerId` (must already be a member). Call in a transaction. */
export async function transferOwnership(q: Queryable, worldId: string, fromUserId: string, toUserId: string): Promise<void> {
  await q.query(`UPDATE memberships SET role = 'builder', updated_at = now() WHERE world_id = $1 AND user_id = $2 AND role = 'owner'`, [worldId, fromUserId]);
  await q.query(`UPDATE memberships SET role = 'owner', granted_by = $3, updated_at = now() WHERE world_id = $1 AND user_id = $2`, [worldId, toUserId, fromUserId]);
  await q.query(`UPDATE worlds SET owner_id = $2, updated_at = now() WHERE id = $1`, [worldId, toUserId]);
}

export async function userOwnsAnyWorld(q: Queryable, userId: string): Promise<boolean> {
  const r = await q.query(`SELECT 1 FROM memberships m JOIN worlds w ON w.id = m.world_id AND w.deleted_at IS NULL WHERE m.user_id = $1 AND m.role = 'owner' LIMIT 1`, [userId]);
  return (r.rowCount ?? 0) > 0;
}
