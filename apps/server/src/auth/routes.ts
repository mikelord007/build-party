import { createId, DEFAULT_AVATAR, GuestCreateRequest, PLAYER_COLOURS, ProfileUpdateRequest, RecoveryRedeemRequest, SessionIdentity } from "@buildparty/protocol";
import { Router } from "express";
import type { AppContext } from "../context.js";
import { lockRecoveryLinkByHash, insertRecoveryLink, markRecoveryLinkUsed, revokeUnusedRecoveryLinks } from "../db/repos/recovery.js";
import { revokeOtherSessions, revokeSession } from "../db/repos/sessions.js";
import { getUser, insertUser, markUserDurable, updateUserProfile, type UserRow } from "../db/repos/users.js";
import { userOwnsAnyWorld } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import { rateLimit } from "../http/rate-limit.js";
import { auth, clearSessionCookie, createSession, requireAuth, setSessionCookie } from "./session.js";
import { generateToken, hashToken, newId, tokenHasKind } from "./tokens.js";

export function identityOf(user: UserRow): SessionIdentity {
  return SessionIdentity.parse({
    userId: user.id,
    displayName: user.displayName,
    kind: user.kind,
    avatarColour: user.avatarColour,
    createdAt: user.createdAt.toISOString(),
  });
}

function profileOf(user: UserRow) {
  return { identity: identityOf(user), avatar: user.avatar };
}

/**
 * Identity routes. Session tokens are returned in the JSON body exactly once (for non-cookie clients)
 * and set as an HttpOnly cookie; only their SHA-256 is stored.
 */
export function authRoutes(ctx: AppContext): Router {
  const r = Router();
  const { config, db } = ctx;

  r.post(
    "/session/guest",
    rateLimit(ctx.limiters.guestCreate, (req) => [`ip:${req.ip}`]),
    async (req, res) => {
      if (!config.session.allowGuests) throw new ApiError(403, "guestsDisabled", "Guest sign-in is turned off on this server.");
      const body = GuestCreateRequest.parse(req.body ?? {});
      if (req.auth) {
        // Already signed in on this device: keep the identity (refresh-safe), issue nothing new.
        res.status(200).json({ ...profileOf(req.auth.user), session: { expiresAt: req.auth.session.expiresAt.toISOString() } });
        return;
      }
      const colour = body.avatarColour ?? PLAYER_COLOURS[Math.floor(Math.random() * PLAYER_COLOURS.length)]!;
      const { user, token, session } = await db.tx(async (c) => {
        const user = await insertUser(c, { id: createId("user"), displayName: body.displayName, avatarColour: colour, avatar: body.avatar ?? DEFAULT_AVATAR });
        const s = await createSession(c, { userId: user.id, ttlDays: config.session.ttlDays, userAgent: req.get("user-agent") });
        await ctx.audit(c, req, { actorUserId: user.id, action: "session.guestCreated", targetType: "user", targetId: user.id });
        return { user, ...s };
      });
      setSessionCookie(res, config, token, session.expiresAt);
      res.status(201).json({ ...profileOf(user), token, session: { expiresAt: session.expiresAt.toISOString() } });
    },
  );

  r.get("/session", requireAuth, (req, res) => {
    const a = auth(req);
    res.json({ ...profileOf(a.user), session: { expiresAt: a.session.expiresAt.toISOString(), via: a.via } });
  });

  /** Swap the session token (e.g. after privilege changes); the old token stops working immediately. */
  r.post("/session/rotate", requireAuth, async (req, res) => {
    const a = auth(req);
    const { token, session } = await db.tx(async (c) => {
      const next = await createSession(c, { userId: a.user.id, ttlDays: config.session.ttlDays, userAgent: req.get("user-agent") });
      const revoked = await revokeSession(c, a.session.id, "rotated", next.session.id);
      if (!revoked) throw new ApiError(401, "sessionExpired", "This session was already ended.");
      await ctx.audit(c, req, { action: "session.rotated", targetType: "session", targetId: a.session.id });
      return next;
    });
    setSessionCookie(res, config, token, session.expiresAt);
    res.json({ ...profileOf(a.user), token, session: { expiresAt: session.expiresAt.toISOString() } });
  });

  r.post("/session/logout", requireAuth, async (req, res) => {
    const a = auth(req);
    await db.tx(async (c) => {
      await revokeSession(c, a.session.id, "logout");
      await ctx.audit(c, req, { action: "session.loggedOut", targetType: "session", targetId: a.session.id });
    });
    ctx.services?.bus.sessionsRevoked(a.user.id, [a.session.id]);
    clearSessionCookie(res, config);
    res.status(204).end();
  });

  r.post("/session/revoke-others", requireAuth, async (req, res) => {
    const a = auth(req);
    const revoked = await db.tx(async (c) => {
      const n = await revokeOtherSessions(c, a.user.id, a.session.id);
      await ctx.audit(c, req, { action: "session.revokedOthers", targetType: "user", targetId: a.user.id, details: { revoked: n } });
      return n;
    });
    ctx.services?.bus.sessionsRevoked(a.user.id, "all", a.session.id);
    res.json({ revoked });
  });

  r.patch("/me/profile", requireAuth, async (req, res) => {
    const a = auth(req);
    const body = ProfileUpdateRequest.parse(req.body ?? {});
    const user = await db.tx(async (c) => {
      const u = await updateUserProfile(c, a.user.id, body);
      await ctx.audit(c, req, { action: "profile.updated", targetType: "user", targetId: a.user.id, details: { fields: Object.keys(body) } });
      return u;
    });
    // Live: every room this user is in updates their name / colour / avatar for everyone.
    ctx.services?.bus.profileChanged({ userId: user.id, displayName: user.displayName, avatarColour: user.avatarColour, avatar: user.avatar });
    res.json(profileOf(user));
  });

  /**
   * Durable sign-in for owners: a one-time, expiring link that restores this identity on another
   * device. Returned to the signed-in owner to copy. To email it instead, plug an email provider in
   * here (send `url` to a verified `user_credentials` address) and stop returning it in the body.
   */
  r.post("/me/recovery-links", requireAuth, async (req, res) => {
    const a = auth(req);
    if (!(await userOwnsAnyWorld(db, a.user.id))) {
      throw new ApiError(403, "notAnOwner", "Recovery links are for world owners. Create a world first.");
    }
    const token = generateToken("recovery");
    const link = await db.tx(async (c) => {
      await revokeUnusedRecoveryLinks(c, a.user.id);
      const l = await insertRecoveryLink(c, {
        id: newId("recovery"),
        userId: a.user.id,
        tokenHash: hashToken(token),
        ttlMs: config.recoveryLinkTtlMin * 60_000,
        createdBySessionId: a.session.id,
      });
      await markUserDurable(c, a.user.id);
      await ctx.audit(c, req, { action: "recovery.linkCreated", targetType: "recoveryLink", targetId: l.id });
      return l;
    });
    // Fragment, not query: the secret never reaches server or proxy access logs.
    res.status(201).json({ url: `${config.appOrigin}/recover#${token}`, token, expiresAt: link.expiresAt.toISOString() });
  });

  r.post(
    "/session/recover",
    rateLimit(ctx.limiters.recoveryRedeem, (req) => [`ip:${req.ip}`]),
    async (req, res) => {
      const { token } = RecoveryRedeemRequest.parse(req.body ?? {});
      if (!tokenHasKind(token, "recovery")) throw new ApiError(404, "recoveryLinkInvalid", "This sign-in link is not valid.");
      const result = await db.tx(async (c) => {
        const link = await lockRecoveryLinkByHash(c, hashToken(token));
        if (!link || link.revokedAt) throw new ApiError(404, "recoveryLinkInvalid", "This sign-in link is not valid. Ask for a new one.");
        if (link.usedAt) throw new ApiError(410, "recoveryLinkUsed", "This sign-in link was already used. Ask for a new one.");
        if (link.expired) throw new ApiError(410, "recoveryLinkExpired", "This sign-in link has expired. Ask for a new one.");
        const user = await getUser(c, link.userId);
        if (!user) throw new ApiError(404, "recoveryLinkInvalid", "This sign-in link is not valid.");
        const s = await createSession(c, { userId: user.id, ttlDays: config.session.ttlDays, userAgent: req.get("user-agent") });
        await markRecoveryLinkUsed(c, link.id, s.session.id);
        // The device's previous (guest) session is replaced.
        if (req.auth && req.auth.session.id !== s.session.id) await revokeSession(c, req.auth.session.id, "recovered", s.session.id);
        await ctx.audit(c, req, { actorUserId: user.id, action: "session.recovered", targetType: "recoveryLink", targetId: link.id });
        return { user, ...s };
      });
      setSessionCookie(res, config, result.token, result.session.expiresAt);
      res.json({ ...profileOf(result.user), token: result.token, session: { expiresAt: result.session.expiresAt.toISOString() } });
    },
  );

  return r;
}
