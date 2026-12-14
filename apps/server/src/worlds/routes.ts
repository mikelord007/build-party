import {
  createId,
  CreateWorldRequest,
  CreateWorldResponse,
  type WorldCreateStep,
  MemberRoleChangeRequest,
  RoomReconnectRequest,
  RoomReconnectResponse,
  RoomTicketRequest,
  RoomTicketResponse,
  type SeatReservation,
  TransferOwnershipRequest,
  WorldUpdateRequest,
  Invite,
  InviteCreateRequest,
  InviteCreateResponse,
  InviteRedeemRequest,
  InviteRedeemResponse,
  type Role,
  type WorldSummaryDto,
} from "@buildparty/protocol";
import { Router } from "express";
import { mintRoomTicket, type ServerRoomTicketClaims } from "../auth/room-ticket.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import { createStarterWorld } from "../world/bootstrap.js";
import { auth, requireAuth } from "../auth/session.js";
import { constantTimeEqual, generateToken, hashToken, tokenHasKind } from "../auth/tokens.js";
import type { AppContext } from "../context.js";
import { findInviteByHash, incrementInviteUses, insertInvite, type InviteRow, listInvites, lockInviteByHash, revokeInvite } from "../db/repos/invites.js";
import { getUser, type UserRow } from "../db/repos/users.js";
import {
  deleteMembership,
  getBranch,
  getMembership,
  getWorld,
  insertBranch,
  insertMembership,
  insertWorld,
  listBranches,
  listMembers,
  listWorldsForUser,
  setMemberRole,
  softDeleteWorld,
  touchMembershipOpened,
  transferOwnership,
  updateWorld,
  type WorldRow,
} from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import { rateLimit } from "../http/rate-limit.js";
import type { WorldDiskLocator } from "../storage/world-storage.js";
import { authorize, resolveReleaseAccess, ROLE_RANK, roleCan, worldAccess } from "./authorize.js";

const MAIN_BRANCH = "main";

function inviteDto(i: InviteRow): Invite {
  return Invite.parse({
    inviteId: i.id,
    worldId: i.worldId,
    role: i.role,
    createdBy: i.createdBy,
    createdAt: i.createdAt.toISOString(),
    expiresAt: i.expiresAt.toISOString(),
    maxUses: i.maxUses,
    uses: i.uses,
    revoked: i.revokedAt !== null,
  });
}

function worldDto(w: WorldRow, role: Role) {
  return {
    worldId: w.id,
    title: w.title,
    description: w.description,
    ownerId: w.ownerId,
    visibility: w.visibility,
    startEmpty: w.startEmpty,
    defaultBranchId: w.defaultBranchId,
    role,
    // Provenance label so the UI can say where the world lives (never secrets).
    storage: { provider: w.storageProvider, region: w.storageRegion },
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
    // The creation prompt is private to people who can build.
    ...(roleCan(role, "edit") && w.createdFromPrompt ? { createdFromPrompt: w.createdFromPrompt } : {}),
  };
}

function inviteError(i: (InviteRow & { expired: boolean }) | null): ApiError | null {
  if (!i) return new ApiError(404, "inviteNotFound", "This invite link is not valid. Ask for a new one.");
  if (i.revokedAt) return new ApiError(410, "inviteRevoked", "This invite was cancelled by the world owner.");
  if (i.expired) return new ApiError(410, "inviteExpired", "This invite has expired. Ask for a new one.");
  if (i.uses >= i.maxUses) return new ApiError(410, "inviteUsedUp", "This invite has already been used the maximum number of times.");
  return null;
}

export function worldRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config } = ctx;

  // -------------------------------------------------------------------------------------------
  // Worlds
  // -------------------------------------------------------------------------------------------

  r.post("/worlds", requireAuth, async (req, res) => {
    const a = auth(req);
    const body = CreateWorldRequest.parse(req.body ?? {});
    const worldId = createId("world");
    // Progress steps (disk -> seed -> room [-> agent]): returned in the 201 body, and streamed as SSE
    // `step` events (then `created` or `error`) when the client asks with Accept: text/event-stream.
    const sse = String(req.headers.accept ?? "").includes("text/event-stream");
    const steps: WorldCreateStep[] = [];
    const sendEvent = (event: string, data: unknown) => {
      if (sse && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const step = (s2: WorldCreateStep) => {
      steps.push(s2);
      sendEvent("step", s2);
    };
    const fail = (status: number, code: ApiError["code"], message: string, key: WorldCreateStep["key"]): never => {
      step({ key, label: key === "disk" ? "Creating the world disk" : "Committing the starter island", status: "failed", ms: null, detail: message.slice(0, 200) });
      throw new ApiError(status, code, message);
    };
    if (sse) {
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
    }
    try {
      let locator: WorldDiskLocator;
      const t0 = Date.now();
      try {
        locator = await ctx.storage.createWorldDisk({ worldId, ownerId: a.user.id });
      } catch (err) {
        req.log.error("world disk creation failed", { err, worldId });
        return fail(503, "storageUnavailable", "World storage is unavailable right now. Try again in a moment.", "disk");
      }
      try {
        await db.tx(async (c) => {
          await insertWorld(c, {
            id: worldId,
            title: body.title,
            description: body.description ?? "",
            ownerId: a.user.id,
            createdFromPrompt: body.prompt ?? null,
            startEmpty: body.startEmpty ?? false,
            terrain: body.terrain,
            storage: locator,
          });
          await insertBranch(c, { worldId, id: MAIN_BRANCH, name: "Main", createdBy: a.user.id });
          await insertMembership(c, { worldId, userId: a.user.id, role: "owner", grantedBy: a.user.id });
          await ctx.audit(c, req, { action: "world.created", worldId, targetType: "world", targetId: worldId, details: { storage: locator.provider, startEmpty: body.startEmpty ?? false } });
        });
      } catch (err) {
        await ctx.storage.deleteWorldDisk(locator).catch((e) => req.log.warn("orphaned world disk cleanup failed", { err: e, worldId }));
        throw err;
      }
      step({
        key: "disk",
        label: locator.provider === "archil" ? "Archil world disk created" : "World disk created (local dev mode, not Archil)",
        status: "done",
        ms: Date.now() - t0,
        detail: null,
      });
      let revision = 0;
      const services = ctx.services;
      if (services && services.storage === ctx.storage) {
        // Revision 1: the generated starter island, published through the commit service.
        const t1 = Date.now();
        try {
          const started = await createStarterWorld(services, {
            worldId,
            branchId: MAIN_BRANCH,
            diskId: locator.diskId,
            ownerId: a.user.id,
            title: body.title,
            description: body.description ?? "",
            createdAt: new Date(),
            terrain: body.terrain,
          });
          revision = started.revision;
        } catch (err) {
          req.log.error("starter world generation failed", { err, worldId });
          await softDeleteWorld(db, worldId).catch(() => undefined);
          await ctx.storage.deleteWorldDisk(locator).catch(() => undefined);
          return fail(503, "storageUnavailable", "The world could not be created right now. Try again in a moment.", "seed");
        }
        step({ key: "seed", label: body.startEmpty ? "Empty world committed" : "Starter island committed", status: "done", ms: Date.now() - t1, detail: `version ${revision}` });
        step({ key: "room", label: "World ready to open", status: "done", ms: 0, detail: "The live room starts when the first player joins." });
        const hook = services.onWorldCreated;
        if (hook) {
          const prompted = !!body.prompt?.trim();
          if (prompted) step({ key: "agent", label: "Your agent is building from your prompt", status: "pending", ms: null, detail: "Each piece is a separate agent job; it does not count against your agent limits." });
          // The hook reports `wake` / `plan` steps while it starts; the response waits for them only
          // briefly (never for the plan itself, which runs on after the world is open).
          let open = true;
          let woke: () => void = () => undefined;
          const started = new Promise<void>((r) => (woke = r));
          const run = Promise.resolve(
            hook({ worldId, branchId: MAIN_BRANCH, ownerId: a.user.id, revision, startEmpty: body.startEmpty ?? false }, body.prompt ?? null, (st) => {
              if (open && steps.length < 8) step(st);
              if (st.key === "plan" || st.key === "wake") woke();
            }),
          ).catch((err) => req.log.error("onWorldCreated hook failed", { err, worldId }));
          if (prompted) await Promise.race([started.then(() => new Promise((r) => setTimeout(r, 25))), run, new Promise((r) => setTimeout(r, 1500))]);
          open = false;
        }
      }
      const out = CreateWorldResponse.parse({ worldId, branchId: MAIN_BRANCH, revision, steps });
      if (sse) {
        sendEvent("created", out);
        res.end();
      } else res.status(201).json(out);
    } catch (err) {
      if (!sse) throw err;
      const e = err instanceof ApiError ? { code: err.code, message: err.message } : { code: "internal", message: "The world could not be created." };
      if (!(err instanceof ApiError)) req.log.error("world creation failed", { err, worldId });
      sendEvent("error", { error: e });
      res.end();
    }
  });

  r.get("/worlds", requireAuth, async (req, res) => {
    const worlds = await listWorldsForUser(db, auth(req).user.id);
    // Live occupancy of the world's draft rooms hosted by THIS process (0 without rooms; a world
    // hosted by another API process also reads 0 here).
    const players = (worldId: string) =>
      (ctx.services?.rooms?.rooms(worldId) ?? []).filter((x) => x.target.kind === "draft").reduce((n, x) => n + x.players.filter((p) => p.connected).length, 0);
    const out: WorldSummaryDto[] = worlds.map(({ defaultBranchId, thumbnailRevision, thumbnailHash, ...w }) => ({
      ...w,
      lastOpenedAt: w.lastOpenedAt?.toISOString() ?? null,
      updatedAt: w.updatedAt.toISOString(),
      thumbnail: thumbnailHash && thumbnailRevision ? { hash: thumbnailHash, url: `/api/worlds/${w.worldId}/branches/${defaultBranchId}/revisions/${thumbnailRevision}/thumbnail` } : null,
      currentPlayers: players(w.worldId),
    }));
    res.json({ worlds: out });
  });

  r.get("/worlds/:worldId", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world, role } = worldAccess(req);
    const branches = await listBranches(db, world.id);
    res.json({
      world: worldDto(world, role),
      branches: branches.map((b) => ({ branchId: b.id, name: b.name, headRevision: b.headRevision, headRevisionId: b.headRevisionId })),
    });
  });

  r.patch("/worlds/:worldId", requireAuth, authorize(db, "edit"), async (req, res) => {
    const { world, role } = worldAccess(req);
    const body = WorldUpdateRequest.parse(req.body ?? {});
    if (body.visibility !== undefined && !roleCan(role, "changeVisibility")) {
      throw new ApiError(403, "forbidden", "Only the owner can change who can see this world.", { action: "changeVisibility", role });
    }
    const updated = await db.tx(async (c) => {
      const w = await updateWorld(c, world.id, body);
      if (!w) throw new ApiError(404, "worldNotFound", "This world does not exist.");
      await ctx.audit(c, req, { action: "world.updated", worldId: world.id, targetType: "world", targetId: world.id, details: { fields: Object.keys(body) } });
      return w;
    });
    res.json({ world: worldDto(updated, role) });
  });

  r.delete("/worlds/:worldId", requireAuth, authorize(db, "deleteWorld"), async (req, res) => {
    const { world } = worldAccess(req);
    await db.tx(async (c) => {
      await softDeleteWorld(c, world.id);
      await ctx.audit(c, req, { action: "world.deleted", worldId: world.id, targetType: "world", targetId: world.id });
    });
    ctx.services?.bus.worldDeleted(world.id);
    res.status(204).end();
  });

  // -------------------------------------------------------------------------------------------
  // Members and roles
  // -------------------------------------------------------------------------------------------

  r.get("/worlds/:worldId/members", requireAuth, authorize(db, "observe"), async (req, res) => {
    const members = await listMembers(db, worldAccess(req).world.id);
    res.json({ members: members.map((m) => ({ ...m, joinedAt: m.joinedAt.toISOString() })) });
  });

  r.patch("/worlds/:worldId/members/:userId", requireAuth, authorize(db, "manageRoles"), async (req, res) => {
    const { world } = worldAccess(req);
    const { role } = MemberRoleChangeRequest.parse(req.body ?? {});
    const targetId = String(req.params.userId);
    await db.tx(async (c) => {
      const m = await getMembership(c, world.id, targetId, true);
      if (!m) throw new ApiError(404, "memberNotFound", "That person is not a member of this world.");
      if (m.role === "owner") throw new ApiError(409, "ownerCannotBeChanged", "Transfer ownership instead of changing the owner's role.");
      await setMemberRole(c, world.id, targetId, role, auth(req).user.id);
      await ctx.audit(c, req, { action: "member.roleChanged", worldId: world.id, targetType: "user", targetId, details: { from: m.role, to: role } });
    });
    ctx.services?.bus.membershipChanged(world.id, targetId, role);
    res.json({ userId: targetId, role });
  });

  r.delete("/worlds/:worldId/members/:userId", requireAuth, authorize(db, "manageRoles"), async (req, res) => {
    const { world } = worldAccess(req);
    const targetId = String(req.params.userId);
    await db.tx(async (c) => {
      const m = await getMembership(c, world.id, targetId, true);
      if (!m) throw new ApiError(404, "memberNotFound", "That person is not a member of this world.");
      if (m.role === "owner") throw new ApiError(409, "ownerCannotBeChanged", "The owner cannot be removed. Transfer ownership first.");
      await deleteMembership(c, world.id, targetId);
      await ctx.audit(c, req, { action: "member.removed", worldId: world.id, targetType: "user", targetId, details: { role: m.role } });
    });
    ctx.services?.bus.membershipChanged(world.id, targetId, null);
    res.status(204).end();
  });

  r.post("/worlds/:worldId/leave", requireAuth, authorize(db, "observe"), async (req, res) => {
    const { world, membership } = worldAccess(req);
    if (!membership) throw new ApiError(404, "memberNotFound", "You are not a member of this world.");
    if (membership.role === "owner") throw new ApiError(409, "ownerCannotBeChanged", "Transfer ownership before leaving your world.");
    await db.tx(async (c) => {
      await deleteMembership(c, world.id, membership.userId);
      await ctx.audit(c, req, { action: "member.left", worldId: world.id, targetType: "user", targetId: membership.userId });
    });
    ctx.services?.bus.membershipChanged(world.id, membership.userId, null);
    res.status(204).end();
  });

  r.post("/worlds/:worldId/transfer-ownership", requireAuth, authorize(db, "transferOwnership"), async (req, res) => {
    const { world } = worldAccess(req);
    const { userId } = TransferOwnershipRequest.parse(req.body ?? {});
    const me = auth(req).user.id;
    if (userId === me) throw new ApiError(400, "invalidRequest", "You already own this world.");
    await db.tx(async (c) => {
      const target = await getMembership(c, world.id, userId, true);
      if (!target) throw new ApiError(404, "memberNotFound", "Ownership can only go to a member of this world.");
      await transferOwnership(c, world.id, me, userId);
      await ctx.audit(c, req, { action: "world.ownershipTransferred", worldId: world.id, targetType: "user", targetId: userId, details: { from: me } });
    });
    const newRole = await getMembership(db, world.id, me);
    ctx.services?.bus.membershipChanged(world.id, userId, "owner");
    if (newRole) ctx.services?.bus.membershipChanged(world.id, me, newRole.role);
    res.json({ worldId: world.id, ownerId: userId });
  });

  // -------------------------------------------------------------------------------------------
  // Invites
  // -------------------------------------------------------------------------------------------

  r.post("/worlds/:worldId/invites", requireAuth, authorize(db, "manageInvites"), async (req, res) => {
    const { world } = worldAccess(req);
    const body = InviteCreateRequest.parse({ worldId: world.id, ...(req.body ?? {}) });
    if (body.worldId !== world.id) throw new ApiError(400, "invalidRequest", "worldId in the body does not match the URL.");
    const token = generateToken("invite");
    const invite = await db.tx(async (c) => {
      const i = await insertInvite(c, {
        id: createId("invite"),
        worldId: world.id,
        role: body.role,
        codeHash: hashToken(token),
        createdBy: auth(req).user.id,
        expiresInSec: body.expiresInSec,
        maxUses: body.maxUses,
      });
      await ctx.audit(c, req, { action: "invite.created", worldId: world.id, targetType: "invite", targetId: i.id, details: { role: i.role, maxUses: i.maxUses } });
      return i;
    });
    // Fragment, not query: the code never reaches access logs or Referer headers.
    res.status(201).json(InviteCreateResponse.parse({ invite: inviteDto(invite), token, url: `${config.appOrigin}/join#${token}` }));
  });

  r.get("/worlds/:worldId/invites", requireAuth, authorize(db, "manageInvites"), async (req, res) => {
    const invites = await listInvites(db, worldAccess(req).world.id);
    res.json({ invites: invites.map(inviteDto) });
  });

  r.post("/worlds/:worldId/invites/:inviteId/revoke", requireAuth, authorize(db, "manageInvites"), async (req, res) => {
    const { world } = worldAccess(req);
    const invite = await db.tx(async (c) => {
      const i = await revokeInvite(c, world.id, String(req.params.inviteId), auth(req).user.id);
      if (!i) throw new ApiError(404, "inviteNotFound", "No such invite in this world.");
      await ctx.audit(c, req, { action: "invite.revoked", worldId: world.id, targetType: "invite", targetId: i.id });
      return i;
    });
    res.json({ invite: inviteDto(invite) });
  });

  const inviteLimiter = rateLimit(ctx.limiters.inviteRedeem, (req) => [`ip:${req.ip}`, req.auth ? `user:${req.auth.user.id}` : null]);

  /** What an invite opens (for the invitation card) without consuming it. */
  r.post("/invites/inspect", requireAuth, inviteLimiter, async (req, res) => {
    const { token } = InviteRedeemRequest.parse(req.body ?? {});
    const hash = hashToken(token);
    const invite = tokenHasKind(token, "invite") ? await findInviteByHash(db, hash) : null;
    const err = inviteError(invite && constantTimeEqual(invite.codeHash, hash) ? invite : null);
    if (err) throw err;
    const world = await getWorld(db, invite!.worldId);
    if (!world) throw new ApiError(404, "inviteNotFound", "This invite link is not valid.");
    const owner = await getUser(db, world.ownerId);
    res.json({ worldId: world.id, worldTitle: world.title, ownerName: owner?.displayName ?? null, role: invite!.role, expiresAt: invite!.expiresAt.toISOString() });
  });

  r.post("/invites/redeem", requireAuth, inviteLimiter, async (req, res) => {
    const { token } = InviteRedeemRequest.parse(req.body ?? {});
    const me = auth(req).user;
    if (!tokenHasKind(token, "invite")) throw inviteError(null)!;
    const hash = hashToken(token);
    const result = await db.tx(async (c) => {
      const invite = await lockInviteByHash(c, hash);
      const err = inviteError(invite && constantTimeEqual(invite.codeHash, hash) ? invite : null);
      if (err) throw err;
      const i = invite!;
      const world = await getWorld(c, i.worldId);
      if (!world) throw new ApiError(404, "inviteNotFound", "This invite link is not valid.");
      const existing = await getMembership(c, i.worldId, me.id, true);
      if (existing && ROLE_RANK[existing.role] >= ROLE_RANK[i.role]) {
        // Never downgrade; nothing changes, so the invite use is not consumed.
        return { worldId: i.worldId, role: existing.role, changed: false };
      }
      if (existing) await setMemberRole(c, i.worldId, me.id, i.role, i.createdBy, i.id);
      else await insertMembership(c, { worldId: i.worldId, userId: me.id, role: i.role, grantedBy: i.createdBy, viaInviteId: i.id });
      await incrementInviteUses(c, i.id);
      await ctx.audit(c, req, { action: "invite.redeemed", worldId: i.worldId, targetType: "invite", targetId: i.id, details: { role: i.role, upgradedFrom: existing?.role ?? null } });
      return { worldId: i.worldId, role: i.role as Role, changed: true };
    });
    if (result.changed) ctx.services?.bus.membershipChanged(result.worldId, me.id, result.role);
    res.json(InviteRedeemResponse.parse({ worldId: result.worldId, role: result.role }));
  });

  // -------------------------------------------------------------------------------------------
  // Room tickets
  // -------------------------------------------------------------------------------------------

  /** Reserve a seat in THE room for this ticket (null when the server runs without rooms). */
  const reserve = async (ticket: string, claims: ServerRoomTicketClaims, partyId?: string): Promise<SeatReservation | null> => {
    const rooms = ctx.services?.rooms;
    if (!rooms) return null;
    try {
      return await rooms.reserveSeat({ ticket, claims, target: claims.target, ...(partyId ? { partyId } : {}) });
    } catch (err) {
      ctx.logger.warn("seat reservation failed", { err, worldId: claims.worldId, branchId: claims.branchId });
      if (err instanceof LeaseUnavailableError) {
        throw new ApiError(503, "worldBusy", "This world is open on another server right now. Try again in a few seconds.");
      }
      throw new ApiError(503, "roomUnavailable", "The world could not be opened right now. Try again in a moment.");
    }
  };

  const ticketClaimsFor = (user: UserRow, sessionId: string) => ({
    sub: user.id,
    displayName: user.displayName,
    sid: sessionId,
    avatarColour: user.avatarColour,
    avatar: user.avatar,
  });

  r.post("/worlds/:worldId/room-ticket", requireAuth, authorize(db, "observe"), async (req, res) => {
    const a = auth(req);
    const { world, role, membership } = worldAccess(req);
    const { branchId = world.defaultBranchId } = RoomTicketRequest.parse(req.body ?? {});
    const branch = await getBranch(db, world.id, branchId);
    if (!branch) throw new ApiError(404, "notFound", "This branch does not exist.");
    const { ticket, claims } = mintRoomTicket(
      ctx.ticketKey,
      { ...ticketClaimsFor(a.user, a.session.id), worldId: world.id, branchId, role, target: { kind: "draft" } },
      { ttlSec: config.roomTicketTtlSec, nowMs: ctx.now() },
    );
    if (membership) await touchMembershipOpened(db, world.id, a.user.id);
    const reservation = await reserve(ticket, claims);
    res.json(
      RoomTicketResponse.parse({
        ticket,
        expiresAt: new Date(claims.exp * 1000).toISOString(),
        worldId: world.id,
        branchId,
        role,
        target: claims.target,
        ...(reservation ? { reservation } : {}),
      }),
    );
  });

  /** Manual reconnection inside the grace window (only the seat's own user; 404 once expired). */
  r.post("/rooms/reconnect", requireAuth, async (req, res) => {
    const a = auth(req);
    const { reconnectionToken } = RoomReconnectRequest.parse(req.body ?? {});
    const rooms = ctx.services?.rooms;
    const reservation = rooms ? await rooms.reconnect({ userId: a.user.id, reconnectionToken }) : null;
    if (!reservation) throw new ApiError(404, "notFound", "That seat is no longer reserved. Join again with a new room ticket.");
    res.json(RoomReconnectResponse.parse({ reservation }));
  });

  r.post("/releases/:releaseId/room-ticket", requireAuth, async (req, res) => {
    const a = auth(req);
    const access = await resolveReleaseAccess(db, String(req.params.releaseId), a.user.id);
    if (!access) throw new ApiError(404, "releaseNotFound", "This game does not exist or is not shared with you.");
    const { release } = access;
    const { partyId } = RoomTicketRequest.parse(req.body ?? {});
    const { ticket, claims } = mintRoomTicket(
      ctx.ticketKey,
      { ...ticketClaimsFor(a.user, a.session.id), worldId: release.worldId, branchId: release.branchId, role: access.role, target: { kind: "release", releaseId: release.id } },
      { ttlSec: config.roomTicketTtlSec, nowMs: ctx.now() },
    );
    const reservation = await reserve(ticket, claims, partyId);
    // --- branching: count plays of a published game (one per ticket issued)
    await db.query(`UPDATE releases SET play_count = play_count + 1 WHERE id = $1`, [release.id]).catch(() => undefined);
    // --- end branching
    res.json(
      RoomTicketResponse.parse({
        ticket,
        expiresAt: new Date(claims.exp * 1000).toISOString(),
        worldId: release.worldId,
        branchId: release.branchId,
        releaseId: release.id,
        role: access.role,
        target: claims.target,
        ...(reservation ? { reservation } : {}),
      }),
    );
  });

  return r;
}
