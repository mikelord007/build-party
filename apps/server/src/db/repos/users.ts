import type { Queryable } from "../db.js";

export interface AvatarOptions {
  body: "bean" | "block" | "cone" | "orb";
  hat: "none" | "partyHat" | "hardHat" | "crown" | "wizardHat" | "bucketHat" | "antlers" | "headphones";
  face: "dots" | "sleepy" | "wide" | "visor";
}

export interface UserRow {
  id: string;
  kind: "guest" | "account";
  displayName: string;
  avatarColour: string;
  avatar: AvatarOptions;
  createdAt: Date;
  updatedAt: Date;
}

const COLS = `id, kind, display_name AS "displayName", avatar_colour AS "avatarColour", avatar, created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function insertUser(q: Queryable, u: { id: string; displayName: string; avatarColour: string; avatar: AvatarOptions }): Promise<UserRow> {
  const r = await q.query<UserRow>(
    `INSERT INTO users (id, display_name, avatar_colour, avatar) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
    [u.id, u.displayName, u.avatarColour, JSON.stringify(u.avatar)],
  );
  return r.rows[0]!;
}

export async function getUser(q: Queryable, id: string): Promise<UserRow | null> {
  const r = await q.query<UserRow>(`SELECT ${COLS} FROM users WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function updateUserProfile(
  q: Queryable,
  id: string,
  patch: { displayName?: string; avatarColour?: string; avatar?: AvatarOptions },
): Promise<UserRow> {
  const r = await q.query<UserRow>(
    `UPDATE users SET
       display_name = COALESCE($2, display_name),
       avatar_colour = COALESCE($3, avatar_colour),
       avatar = COALESCE($4::jsonb, avatar),
       updated_at = now()
     WHERE id = $1 RETURNING ${COLS}`,
    [id, patch.displayName ?? null, patch.avatarColour ?? null, patch.avatar ? JSON.stringify(patch.avatar) : null],
  );
  return r.rows[0]!;
}

export async function markUserDurable(q: Queryable, id: string): Promise<void> {
  await q.query(`UPDATE users SET kind = 'account', updated_at = now() WHERE id = $1 AND kind = 'guest'`, [id]);
}
