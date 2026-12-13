import { randomBytes } from "node:crypto";
import { Colour, Id, ReleaseId, RoomTicketClaims } from "@buildparty/protocol";
import { z } from "zod";
import { constantTimeEqual, deriveKey, hmac } from "./tokens.js";

/**
 * Short-lived, HMAC-SHA256-signed room join ticket: `v1.<base64url(JSON claims)>.<base64url(sig)>`.
 * Minted by the API after authorization, verified by the Colyseus room in `onAuth`.
 *
 * Claims are the protocol `RoomTicketClaims` extended with server fields (until the protocol adopts
 * them): the session id, what the ticket opens (the editable draft branch, or a published release –
 * a release ticket never opens the original world), and avatar display info. `jti` is the nonce.
 */
export const ServerRoomTicketClaims = RoomTicketClaims.extend({
  /** Session the ticket was minted for (revoking the session should kick the client). */
  sid: Id,
  target: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("draft") }), z.strictObject({ kind: z.literal("release"), releaseId: ReleaseId })]),
  avatarColour: Colour,
  avatar: z.strictObject({ body: z.string().max(20), hat: z.string().max(20), face: z.string().max(20) }),
});
export type ServerRoomTicketClaims = z.infer<typeof ServerRoomTicketClaims>;

const PREFIX = "v1";
const MAX_TICKET_LENGTH = 4096;
/** Accepted clock skew between the API and the room process. */
const CLOCK_SKEW_SEC = 30;

export function roomTicketKey(sessionSecret: string): Buffer {
  return deriveKey(sessionSecret, "room-ticket");
}

export function mintRoomTicket(
  key: Buffer,
  claims: Omit<ServerRoomTicketClaims, "iat" | "exp" | "jti">,
  options: { ttlSec: number; nowMs?: number },
): { ticket: string; claims: ServerRoomTicketClaims } {
  const iat = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const full = ServerRoomTicketClaims.parse({ ...claims, iat, exp: iat + options.ttlSec, jti: `tkt_${randomBytes(16).toString("base64url")}` });
  const payload = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const signingInput = `${PREFIX}.${payload}`;
  return { ticket: `${signingInput}.${hmac(key, signingInput).toString("base64url")}`, claims: full };
}

export type TicketRejection = "malformed" | "badSignature" | "invalidClaims" | "expired" | "notYetValid" | "wrongWorld" | "wrongBranch" | "wrongTarget";

export type VerifyRoomTicketResult = { ok: true; claims: ServerRoomTicketClaims } | { ok: false; reason: TicketRejection };

/**
 * Verify a room ticket. Pass what the room serves (`worldId`, `branchId`, and `releaseId` for a release
 * room) so a ticket for one room can never be used to join another. Replay protection across joins is
 * the room's job: use {@link createTicketReplayGuard} with the returned `jti`/`exp`.
 */
export function verifyRoomTicket(
  ticket: unknown,
  key: Buffer,
  expect: { worldId?: string; branchId?: string; releaseId?: string | null; nowMs?: number } = {},
): VerifyRoomTicketResult {
  if (typeof ticket !== "string" || ticket.length > MAX_TICKET_LENGTH) return { ok: false, reason: "malformed" };
  const parts = ticket.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) return { ok: false, reason: "malformed" };
  const expected = hmac(key, `${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], "base64url");
  if (!constantTimeEqual(expected, given)) return { ok: false, reason: "badSignature" };
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const parsed = ServerRoomTicketClaims.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalidClaims" };
  const c = parsed.data;
  const now = Math.floor((expect.nowMs ?? Date.now()) / 1000);
  if (c.exp <= now) return { ok: false, reason: "expired" };
  if (c.iat > now + CLOCK_SKEW_SEC) return { ok: false, reason: "notYetValid" };
  if (expect.worldId !== undefined && c.worldId !== expect.worldId) return { ok: false, reason: "wrongWorld" };
  if (expect.branchId !== undefined && c.branchId !== expect.branchId) return { ok: false, reason: "wrongBranch" };
  if (expect.releaseId !== undefined) {
    const releaseId = c.target.kind === "release" ? c.target.releaseId : null;
    if (releaseId !== expect.releaseId) return { ok: false, reason: "wrongTarget" };
  }
  return { ok: true, claims: c };
}

/** In-memory single-use guard for ticket ids (one per room process). */
export function createTicketReplayGuard(now: () => number = Date.now) {
  const seen = new Map<string, number>();
  return {
    /** True the first time a jti is seen before its expiry; false on replay. */
    consume(jti: string, expSec: number): boolean {
      const nowSec = Math.floor(now() / 1000);
      if (seen.size > 10_000) for (const [k, exp] of seen) if (exp <= nowSec) seen.delete(k);
      const prior = seen.get(jti);
      if (prior !== undefined && prior > nowSec) return false;
      seen.set(jti, expSec);
      return true;
    },
  };
}
