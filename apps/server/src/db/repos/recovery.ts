import type { Queryable } from "../db.js";

export interface RecoveryLinkRow {
  id: string;
  userId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

export async function insertRecoveryLink(
  q: Queryable,
  r: { id: string; userId: string; tokenHash: Buffer; ttlMs: number; createdBySessionId: string },
): Promise<RecoveryLinkRow> {
  const res = await q.query<RecoveryLinkRow>(
    `INSERT INTO recovery_links (id, user_id, token_hash, expires_at, created_by_session_id)
     VALUES ($1, $2, $3, now() + ($4::bigint * interval '1 millisecond'), $5)
     RETURNING id, user_id AS "userId", expires_at AS "expiresAt", used_at AS "usedAt", revoked_at AS "revokedAt"`,
    [r.id, r.userId, r.tokenHash, r.ttlMs, r.createdBySessionId],
  );
  return res.rows[0]!;
}

/** Locks the row: call inside a transaction. */
export async function lockRecoveryLinkByHash(q: Queryable, tokenHash: Buffer): Promise<(RecoveryLinkRow & { expired: boolean; tokenHash: Buffer }) | null> {
  const res = await q.query<RecoveryLinkRow & { expired: boolean; tokenHash: Buffer }>(
    `SELECT id, user_id AS "userId", expires_at AS "expiresAt", used_at AS "usedAt", revoked_at AS "revokedAt",
            expires_at <= now() AS expired, token_hash AS "tokenHash"
     FROM recovery_links WHERE token_hash = $1 FOR UPDATE`,
    [tokenHash],
  );
  return res.rows[0] ?? null;
}

export async function markRecoveryLinkUsed(q: Queryable, id: string, sessionId: string): Promise<void> {
  await q.query(`UPDATE recovery_links SET used_at = now(), used_by_session_id = $2 WHERE id = $1`, [id, sessionId]);
}

/** Only the newest link stays valid: creating a new one revokes older unused ones. */
export async function revokeUnusedRecoveryLinks(q: Queryable, userId: string): Promise<void> {
  await q.query(`UPDATE recovery_links SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [userId]);
}
