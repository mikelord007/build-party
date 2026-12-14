import { type Action, can, Id, type Role } from "@buildparty/protocol";
import type { Request, RequestHandler } from "express";
import type { Queryable } from "../db/db.js";
import { getLiveRelease, type ReleaseRow } from "../db/repos/releases.js";
import { getMembership, getWorld } from "../db/repos/worlds.js";
import type { WorldAccess } from "../http/context.js";
import { ApiError } from "../http/errors.js";

export const ROLE_RANK: Record<Role, number> = { spectator: 1, player: 2, builder: 3, owner: 4 };

/**
 * Effective access of `userId` to a world draft: membership role, or `spectator` for non-members of
 * a `link`/`public` world, or null (no access – callers answer 404 so private worlds do not leak).
 */
export async function resolveWorldAccess(q: Queryable, worldId: string, userId: string): Promise<WorldAccess | null> {
  if (!Id.safeParse(worldId).success) return null;
  const world = await getWorld(q, worldId);
  if (!world) return null;
  const membership = await getMembership(q, worldId, userId);
  if (membership) return { world, role: membership.role, membership };
  if (world.visibility === "link" || world.visibility === "public") return { world, role: "spectator", membership: null };
  return null;
}

/** Extra server-side actions that are owner-only (beyond the protocol action list). */
export type ServerAction = Action | "deleteWorld" | "transferOwnership" | "changeVisibility" | "restoreRevision";

export function roleCan(role: Role, action: ServerAction): boolean {
  switch (action) {
    case "deleteWorld":
    case "transferOwnership":
    case "changeVisibility":
    // docs/design/experience.md §roles: only the owner restores versions (builders save and visit).
    case "restoreRevision":
      return role === "owner";
    default:
      return can(role, action);
  }
}

/**
 * The one authorization middleware for world routes: `authorize("manageInvites")`. Requires a session,
 * loads the world named by `:worldId`, resolves the caller's role and checks it with the protocol's
 * `can(role, action)`. Strangers get 404 (`worldNotFound`), members without the permission get 403.
 */
export function authorize(q: Queryable, action: ServerAction): RequestHandler {
  return async (req, _res, next) => {
    try {
      if (!req.auth) throw new ApiError(401, "unauthenticated", "Sign in or join as a guest first.");
      const worldId = String(req.params.worldId ?? "");
      const access = await resolveWorldAccess(q, worldId, req.auth.user.id);
      if (!access) throw new ApiError(404, "worldNotFound", "This world does not exist or you do not have access to it.");
      if (!roleCan(access.role, action)) {
        if (action === "restoreRevision") {
          throw new ApiError(403, "restoreOwnerOnly", "Only the world owner can restore a past version. You can still visit it, save it or fork it.", { action, role: access.role });
        }
        throw new ApiError(403, "forbidden", `Your role (${access.role}) cannot do that here.`, { action, role: access.role });
      }
      req.worldAccess = access;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function worldAccess(req: Request): WorldAccess {
  if (!req.worldAccess) throw new Error("authorize() middleware missing on this route");
  return req.worldAccess;
}

/**
 * Release (published game) access is a separate check that never touches world membership: a play
 * link opens the pinned release for play, nothing else.
 * - `public` / `link` releases: anyone signed in may play.
 * - `private` releases: only members of the source world who can `observe` it.
 */
export async function resolveReleaseAccess(q: Queryable, releaseId: string, userId: string): Promise<{ release: ReleaseRow; role: "player" } | null> {
  if (!Id.safeParse(releaseId).success) return null;
  const release = await getLiveRelease(q, releaseId);
  if (!release) return null;
  if (release.visibility === "private") {
    const m = await getMembership(q, release.worldId, userId);
    if (!m || !can(m.role, "observe")) return null;
  }
  return { release, role: "player" };
}
