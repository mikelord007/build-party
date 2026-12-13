import { Room, ServerError, validate, CloseCode, type Client, type AuthContext } from '@colyseus/core';
import { z } from 'zod';
import { Player, WorldState, type WorldJoinOptions } from '../shared/state';
import { verifyTicket, type TicketClaims } from './ticket';

export const TICKET_SECRET = process.env.TICKET_SECRET ?? 'probe-dev-secret-change-me';

/** Room-level counters the probe reads to assert callbacks/handlers fired exactly once. */
export const roomEvents: { type: string; roomId: string; sessionId?: string; detail?: unknown }[] = [];

type WorldClient = Client<{ auth: TicketClaims; userData: { ix: number; iz: number; yaw: number } }>;

const moveMsg = z.object({
  ix: z.number().min(-1).max(1), // input axes, server integrates
  iz: z.number().min(-1).max(1),
  yaw: z.number().min(-Math.PI * 2).max(Math.PI * 2),
});
const editMsg = z.object({ op: z.literal('bump-revision'), by: z.number().int().min(1).max(5) });
const chatMsg = z.object({ text: z.string().min(1).max(200) });

export interface WorldRoomCreateOptions extends WorldJoinOptions {
  patchRateMs?: number; // set via define() default options (server-side wins over client options)
  tickHz?: number;
  reconnectGraceSeconds?: number;
}

function authenticate(options: WorldJoinOptions | undefined): TicketClaims {
  let claims: TicketClaims;
  try {
    claims = verifyTicket(options?.ticket, TICKET_SECRET);
  } catch (e) {
    throw new ServerError(4401, `unauthorized: ${(e as Error).message}`);
  }
  // the ticket is bound to one world+branch: a valid ticket for world A cannot open world B
  if (claims.worldId !== options?.worldId || claims.branch !== options?.branch) {
    throw new ServerError(4403, 'ticket not valid for this world/branch');
  }
  return claims;
}

export class WorldRoom extends Room<{ state: WorldState; client: WorldClient }> {
  maxClients = 16;
  maxMessagesPerSecond = 40; // exceeding => client disconnected
  autoDispose = true;
  private reconnectGrace = 10;

  /**
   * Static onAuth runs during the HTTP matchmake request (and for server-side
   * matchMaker.joinOrCreate calls that pass an AuthContext), BEFORE a room is picked/created.
   * Its return value becomes `client.auth`; the instance onAuth is then skipped.
   */
  static async onAuth(_token: string | undefined, options: WorldJoinOptions, _context: AuthContext) {
    const claims = authenticate(options);
    roomEvents.push({ type: 'static-onAuth', roomId: '-', detail: { sub: claims.sub, world: claims.worldId } });
    return claims;
  }

  messages = {
    move: validate(moveMsg, (client: WorldClient, m) => {
      client.userData = { ix: m.ix, iz: m.iz, yaw: m.yaw };
    }),
    edit: validate(editMsg, (client: WorldClient, m) => {
      if (client.auth?.role === 'player') { client.send('error', { code: 'forbidden' }); return; }
      this.state.revision += m.by;
    }),
    chat: validate(chatMsg, (client: WorldClient, m) => {
      this.broadcast('chat', { from: client.sessionId, text: m.text }, { except: client });
    }),
    // request/response: the return value answers client `room.request('ping', ...)`
    ping: (_client: WorldClient, payload: unknown) => ({ pong: payload, tick: this.state.tick }),
    // probe-only: lets the harness see what raw (unvalidated) junk does
    blob: (_client: WorldClient, payload: unknown) => ({ bytes: JSON.stringify(payload ?? null).length }),
  };

  onCreate(options: WorldRoomCreateOptions) {
    const state = new WorldState();
    state.worldId = options.worldId;
    state.branch = options.branch;
    state.revision = 1;
    this.state = state;
    this.patchRate = options.patchRateMs ?? 50; // ms between state patches (0.18: property, setPatchRate deprecated)
    this.reconnectGrace = options.reconnectGraceSeconds ?? 10;
    const tickHz = options.tickHz ?? 30;
    // fixed-step loop: ctx.dt is always exactly 1/tickHz (framework-owned accumulator)
    this.setFixedTimestep((ctx) => {
      this.state.tick = ctx.tick;
      const speed = 4; // m/s
      this.clients.forEach((c) => {
        const p = this.state.players.get(c.sessionId);
        const u = c.userData;
        if (!p || !u) return;
        p.x += u.ix * speed * ctx.dt;
        p.z += u.iz * speed * ctx.dt;
        p.yaw = u.yaw;
      });
    }, tickHz);
    roomEvents.push({ type: 'create', roomId: this.roomId, detail: { worldId: options.worldId, branch: options.branch, patchRate: this.patchRate, tickHz } });
  }

  onJoin(client: WorldClient, options: WorldJoinOptions) {
    const p = new Player();
    p.name = options.name ?? client.auth?.sub ?? 'anon';
    p.x = 0; p.y = 0; p.z = 0; p.yaw = 0;
    this.state.players.set(client.sessionId, p);
    roomEvents.push({ type: 'join', roomId: this.roomId, sessionId: client.sessionId, detail: { auth: client.auth?.sub } });
  }

  // 0.18: unexpected disconnects go to onDrop (allowReconnection lives here), consented leaves to onLeave
  onDrop(client: WorldClient, code?: number) {
    roomEvents.push({ type: 'drop', roomId: this.roomId, sessionId: client.sessionId, detail: { code } });
    // Server-initiated kicks (validation failure / rate limit = 4002) and shutdown (4001) ALSO
    // arrive here. Don't hand a kicked client a reconnection window: returning without
    // allowReconnection() makes the framework proceed straight to onLeave.
    if (code === CloseCode.WITH_ERROR || code === CloseCode.SERVER_SHUTDOWN) return;
    const p = this.state.players.get(client.sessionId);
    if (p) p.connected = false;
    // Returns a Deferred (timeout => framework calls onLeave). While the room is disposing it
    // returns a plain rejected Promise("disposing") — unhandled, that crashes Node: always catch.
    this.allowReconnection(client, this.reconnectGrace).catch(() => {});
  }

  onReconnect(client: WorldClient) {
    const p = this.state.players.get(client.sessionId);
    if (p) p.connected = true;
    roomEvents.push({ type: 'reconnect', roomId: this.roomId, sessionId: client.sessionId });
  }

  onLeave(client: WorldClient, code?: number) {
    this.state.players.delete(client.sessionId);
    roomEvents.push({ type: 'leave', roomId: this.roomId, sessionId: client.sessionId, detail: { code, consented: code === CloseCode.CONSENTED } });
  }

  onBeforeShutdown() {
    roomEvents.push({ type: 'before-shutdown', roomId: this.roomId });
    this.broadcast('server-shutdown', { inSeconds: 0 });
    // default behaviour is this.disconnect(); a real server would persist/flush first
    void this.disconnect(CloseCode.SERVER_SHUTDOWN);
  }

  onDispose() {
    roomEvents.push({ type: 'dispose', roomId: this.roomId });
  }
}

/** Same room, but authenticating in the INSTANCE onAuth (runs at WebSocket connect, has `client`). */
export class WorldRoomInstanceAuth extends Room<{ state: WorldState; client: WorldClient }> {
  onCreate(options: WorldJoinOptions) {
    const s = new WorldState();
    s.worldId = options.worldId; s.branch = options.branch;
    this.state = s;
  }
  onAuth(client: WorldClient, options: WorldJoinOptions, context: AuthContext) {
    const claims = authenticate(options);
    roomEvents.push({ type: 'instance-onAuth', roomId: this.roomId, sessionId: client.sessionId, detail: { ip: context.ip, hasHeaders: !!context.headers } });
    return claims; // becomes client.auth
  }
  onJoin(client: WorldClient) {
    roomEvents.push({ type: 'join-instance-auth', roomId: this.roomId, sessionId: client.sessionId, detail: { auth: client.auth?.sub } });
  }
}
