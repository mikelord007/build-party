// Server-issued room tickets: base64url(JSON claims) + "." + base64url(HMAC-SHA256).
// The API server mints them; the room verifies them in onAuth. Constant-time compare.
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface TicketClaims {
  sub: string; // user id
  worldId: string;
  branch: string;
  role: 'owner' | 'editor' | 'player';
  exp: number; // unix seconds
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signTicket(claims: TicketClaims, secret: string): string {
  const body = b64u(JSON.stringify(claims));
  const mac = createHmac('sha256', secret).update(body).digest();
  return `${body}.${b64u(mac)}`;
}

export function verifyTicket(ticket: unknown, secret: string, now = Date.now() / 1000): TicketClaims {
  if (typeof ticket !== 'string' || ticket.length > 2048) throw new Error('ticket missing');
  const [body, sig] = ticket.split('.');
  if (!body || !sig) throw new Error('ticket malformed');
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error('ticket signature');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TicketClaims;
  if (typeof claims.exp !== 'number' || claims.exp < now) throw new Error('ticket expired');
  return claims;
}
