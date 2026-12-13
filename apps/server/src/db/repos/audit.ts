import type { Queryable } from "../db.js";

export type AuditAction =
  | "session.guestCreated"
  | "session.rotated"
  | "session.loggedOut"
  | "session.revokedOthers"
  | "session.recovered"
  | "recovery.linkCreated"
  | "profile.updated"
  | "world.created"
  | "world.updated"
  | "world.deleted"
  | "invite.created"
  | "invite.revoked"
  | "invite.redeemed"
  | "member.roleChanged"
  | "member.removed"
  | "member.left"
  | "world.ownershipTransferred";

export interface AuditEntry {
  actorUserId: string | null;
  action: AuditAction;
  worldId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  requestId?: string | null;
  ipHash?: Buffer | null;
  /** Must never contain secrets (tokens, codes): only ids, roles, counts. */
  details?: Record<string, unknown>;
}

export async function recordAudit(q: Queryable, e: AuditEntry): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (actor_user_id, action, world_id, target_type, target_id, request_id, ip_hash, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.actorUserId, e.action, e.worldId ?? null, e.targetType ?? null, e.targetId ?? null, e.requestId ?? null, e.ipHash ?? null, JSON.stringify(e.details ?? {})],
  );
}
