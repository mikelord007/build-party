import type { Role } from "@buildparty/protocol";
import type { SessionRow } from "../db/repos/sessions.js";
import type { UserRow } from "../db/repos/users.js";
import type { MembershipRow, WorldRow } from "../db/repos/worlds.js";
import type { Logger } from "../log/logger.js";

export interface AuthContext {
  user: UserRow;
  session: SessionRow;
  /** How the session token arrived. Cookie-authenticated mutations get the CSRF origin check. */
  via: "cookie" | "bearer";
}

export interface WorldAccess {
  world: WorldRow;
  /** Effective role (membership, or `spectator` for non-members of link/public worlds). */
  role: Role;
  membership: MembershipRow | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      log: Logger;
      auth?: AuthContext;
      worldAccess?: WorldAccess;
    }
  }
}

export {};
