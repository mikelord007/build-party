import type { InvitableRole } from "@buildparty/protocol";
import type { Queryable } from "../db.js";

export interface InviteRow {
  id: string;
  worldId: string;
  role: InvitableRole;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  maxUses: number;
  uses: number;
  revokedAt: Date | null;
}

const COLS = `id, world_id AS "worldId", role, created_by AS "createdBy", created_at AS "createdAt", expires_at AS "expiresAt",
  max_uses AS "maxUses", uses, revoked_at AS "revokedAt"`;

export async function insertInvite(
  q: Queryable,
  i: { id: string; worldId: string; role: InvitableRole; codeHash: Buffer; createdBy: string; expiresInSec: number; maxUses: number },
): Promise<InviteRow> {
  const r = await q.query<InviteRow>(
    `INSERT INTO invites (id, world_id, role, code_hash, created_by, expires_at, max_uses)
     VALUES ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 second'), $7) RETURNING ${COLS}`,
    [i.id, i.worldId, i.role, i.codeHash, i.createdBy, i.expiresInSec, i.maxUses],
  );
  return r.rows[0]!;
}

export async function listInvites(q: Queryable, worldId: string): Promise<InviteRow[]> {
  const r = await q.query<InviteRow>(`SELECT ${COLS} FROM invites WHERE world_id = $1 ORDER BY created_at DESC LIMIT 200`, [worldId]);
  return r.rows;
}

export async function revokeInvite(q: Queryable, worldId: string, inviteId: string, by: string): Promise<InviteRow | null> {
  const r = await q.query<InviteRow>(
    `UPDATE invites SET revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $3) WHERE id = $1 AND world_id = $2 RETURNING ${COLS}`,
    [inviteId, worldId, by],
  );
  return r.rows[0] ?? null;
}

/** Row lock for redemption; also reports expiry against the database clock. */
export async function lockInviteByHash(q: Queryable, codeHash: Buffer): Promise<(InviteRow & { expired: boolean; codeHash: Buffer }) | null> {
  const r = await q.query<InviteRow & { expired: boolean; codeHash: Buffer }>(
    `SELECT ${COLS}, expires_at <= now() AS expired, code_hash AS "codeHash" FROM invites WHERE code_hash = $1 FOR UPDATE`,
    [codeHash],
  );
  return r.rows[0] ?? null;
}

export async function findInviteByHash(q: Queryable, codeHash: Buffer): Promise<(InviteRow & { expired: boolean; codeHash: Buffer }) | null> {
  const r = await q.query<InviteRow & { expired: boolean; codeHash: Buffer }>(
    `SELECT ${COLS}, expires_at <= now() AS expired, code_hash AS "codeHash" FROM invites WHERE code_hash = $1`,
    [codeHash],
  );
  return r.rows[0] ?? null;
}

export async function incrementInviteUses(q: Queryable, id: string): Promise<void> {
  await q.query(`UPDATE invites SET uses = uses + 1 WHERE id = $1`, [id]);
}
