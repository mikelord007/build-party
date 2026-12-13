import type { Queryable } from "../db.js";

export interface SessionRow {
  id: string;
  userId: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

const COLS = `id, user_id AS "userId", created_at AS "createdAt", last_used_at AS "lastUsedAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"`;

export async function insertSession(
  q: Queryable,
  s: { id: string; userId: string; tokenHash: Buffer; ttlMs: number; userAgentHash: Buffer | null },
): Promise<SessionRow> {
  const r = await q.query<SessionRow>(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent_hash)
     VALUES ($1, $2, $3, now() + ($4::bigint * interval '1 millisecond'), $5) RETURNING ${COLS}`,
    [s.id, s.userId, s.tokenHash, s.ttlMs, s.userAgentHash],
  );
  return r.rows[0]!;
}

/** Active (not revoked, not expired) session by token hash. */
export async function findActiveSessionByHash(q: Queryable, tokenHash: Buffer): Promise<SessionRow | null> {
  const r = await q.query<SessionRow>(
    `SELECT ${COLS} FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [tokenHash],
  );
  return r.rows[0] ?? null;
}

export async function touchSession(q: Queryable, id: string): Promise<void> {
  await q.query(`UPDATE sessions SET last_used_at = now() WHERE id = $1 AND last_used_at < now() - interval '5 minutes'`, [id]);
  await q.query(
    `UPDATE users SET last_seen_at = now() WHERE id = (SELECT user_id FROM sessions WHERE id = $1) AND last_seen_at < now() - interval '5 minutes'`,
    [id],
  );
}

export async function revokeSession(
  q: Queryable,
  id: string,
  reason: "logout" | "rotated" | "revoked" | "recovered",
  rotatedTo: string | null = null,
): Promise<boolean> {
  const r = await q.query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $2, rotated_to = $3 WHERE id = $1 AND revoked_at IS NULL`,
    [id, reason, rotatedTo],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Revoke every other active session of the user. Returns the number revoked. */
export async function revokeOtherSessions(q: Queryable, userId: string, keepSessionId: string): Promise<number> {
  const r = await q.query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = 'revoked' WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
    [userId, keepSessionId],
  );
  return r.rowCount ?? 0;
}
