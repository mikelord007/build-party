import type { Request, RequestHandler, Response } from "express";
import type { ServerConfig } from "../config/config.js";
import type { Queryable } from "../db/db.js";
import { findActiveSessionByHash, insertSession, type SessionRow, touchSession } from "../db/repos/sessions.js";
import { getUser, type UserRow } from "../db/repos/users.js";
import { ApiError } from "../http/errors.js";
import { generateToken, hashToken, newId, tokenHasKind } from "./tokens.js";

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!(k in out)) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function readSessionToken(req: Request, cookieName: string): { token: string; via: "cookie" | "bearer" } | null {
  const authz = req.get("authorization");
  if (authz) {
    const m = /^Bearer\s+(\S+)$/i.exec(authz);
    return m ? { token: m[1]!, via: "bearer" } : null;
  }
  const c = parseCookies(req.get("cookie"))[cookieName];
  return c ? { token: c, via: "cookie" } : null;
}

export async function createSession(
  q: Queryable,
  a: { userId: string; ttlDays: number; userAgent?: string | undefined },
): Promise<{ token: string; session: SessionRow }> {
  const token = generateToken("session");
  const session = await insertSession(q, {
    id: newId("session"),
    userId: a.userId,
    tokenHash: hashToken(token),
    ttlMs: a.ttlDays * 86_400_000,
    userAgentHash: a.userAgent ? hashToken(a.userAgent) : null,
  });
  return { token, session };
}

export function setSessionCookie(res: Response, config: ServerConfig, token: string, expiresAt: Date): void {
  res.cookie(config.session.cookieName, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.session.cookieSecure,
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response, config: ServerConfig): void {
  res.clearCookie(config.session.cookieName, { httpOnly: true, sameSite: "lax", secure: config.session.cookieSecure, path: "/" });
}

/** Attach `req.auth` when a valid session token is present (cookie or `Authorization: Bearer`). */
export function loadSession(q: Queryable, config: ServerConfig): RequestHandler {
  return async (req, _res, next) => {
    try {
      const found = readSessionToken(req, config.session.cookieName);
      if (found && tokenHasKind(found.token, "session")) {
        const session = await findActiveSessionByHash(q, hashToken(found.token));
        if (session) {
          const user = await getUser(q, session.userId);
          if (user) {
            req.auth = { user, session, via: found.via };
            void touchSession(q, session.id).catch((err) => req.log.warn("touchSession failed", { err }));
          }
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.auth) return next(new ApiError(401, "unauthenticated", "Sign in or join as a guest first."));
  next();
};

export function auth(req: Request): { user: UserRow; session: SessionRow; via: "cookie" | "bearer" } {
  if (!req.auth) throw new ApiError(401, "unauthenticated", "Sign in or join as a guest first.");
  return req.auth;
}
