import type http from "node:http";
import { createAuthContext, matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import type { RoomTicketTarget, SeatReservation } from "@buildparty/protocol";
import { createTicketReplayGuard, type ServerRoomTicketClaims } from "../auth/room-ticket.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { RoomGateway, RoomInfo, WorldServices } from "../services.js";

/** Close codes the world room uses (besides Colyseus' 4000 consented / 4001 shutdown / 4002 error). */
export const ROOM_CLOSE = {
  /** Server shutting down: reconnect (fresh ticket) after the notice's `reconnectAfterMs`. */
  shutdown: 4001,
  /** Kicked for abuse (flooding / repeated malformed messages). No reconnection window. */
  abuse: 4002,
  /** Removed from the world, world deleted, or session revoked. No reconnection window. */
  removed: 4403,
  /** This process lost the branch's writer lease: fetch a fresh ticket and rejoin. */
  leaseLost: 4409,
} as const;

/** Error code thrown out of `onCreate` when another process holds the branch's writer lease. */
export const LEASE_UNAVAILABLE_CODE = 4503;

export interface RoomRuntimeConfig {
  /** Simulation rate (Hz). */
  tickHz: number;
  /** State patch interval (ms); 50-66 ms = 15-20 Hz. */
  patchRateMs: number;
  /** Seconds a dropped client keeps its seat and character. */
  reconnectGraceSec: number;
  /** Seconds a REST-reserved seat waits for the WebSocket. */
  seatReservationSec: number;
  /** Protocol violations (malformed / oversized / unknown / rate-limited) tolerated per window before a kick. */
  strikeLimit: number;
  strikeWindowMs: number;
  /** Colyseus hard cap on messages per second per client (exceeding it disconnects with 4002). */
  maxMessagesPerSecond: number;
  /** WebSocket frame cap (bytes); must exceed the largest client message (edit.propose, 256 KiB). */
  maxPayloadBytes: number;
  /** Queued `player.input` messages per client (beyond this, inputs are rejected). */
  maxQueuedInputs: number;
  /** Seconds of simulated input a client may run ahead of real time. */
  maxInputLeadSec: number;
}

export const DEFAULT_ROOM_CONFIG: RoomRuntimeConfig = {
  tickHz: 30,
  patchRateMs: 50,
  reconnectGraceSec: 20,
  seatReservationSec: 15,
  strikeLimit: 20,
  strikeWindowMs: 10_000,
  // Counted per clock second, and the clock does not advance while the event loop is blocked: a
  // stall flushes its whole backlog into one "second". 600 = 20 s of 30 Hz input; the per-type
  // buckets (CLIENT_RATE_LIMITS) do the real limiting.
  maxMessagesPerSecond: 600,
  maxPayloadBytes: 512 * 1024,
  maxQueuedInputs: 30,
  maxInputLeadSec: 0.25,
};

/** What a live room exposes to the runtime (directory, Behind-the-world, shutdown). */
export interface LiveRoom {
  readonly roomId: string;
  info(): RoomInfo;
  /** userId owning a dropped seat that still waits for this reconnection token (grace window). */
  reconnectOwner(token: string): string | null;
  /** Notify clients, flush pending commits and close with a reconnect hint. */
  shutdown(reason: string): Promise<void>;
  /** Current avatar positions of the controlling (active, not kicked) seats (agent placement clearance). */
  avatars?(): Array<{ userId: string; position: [number, number, number] }>;
  /** Move a user's avatar (active seat) to `position`; false when the user has no seat here. */
  relocateUser?(userId: string, position: readonly number[]): boolean;
}

export interface RoomRuntime {
  db: Db;
  ticketKey: Buffer;
  services: WorldServices;
  logger: Logger;
  config: RoomRuntimeConfig;
  replay: ReturnType<typeof createTicketReplayGuard>;
  rooms: Map<string, LiveRoom>;
}

let current: RoomRuntime | null = null;

/** The runtime of this process (Colyseus' static `onAuth` and room instances read it). */
export function roomRuntime(): RoomRuntime {
  if (!current) throw new Error("rooms are not attached");
  return current;
}

export function roomKeyFor(target: RoomTicketTarget, worldId: string, branchId: string, partyId?: string): string {
  return target.kind === "draft" ? `draft:${worldId}:${branchId}` : `release:${target.releaseId}:${partyId ?? "public"}`;
}

export interface RoomsHandle {
  gateway: RoomGateway;
  config: RoomRuntimeConfig;
  /** Avatar positions in the draft room(s) of a world branch hosted by this process. */
  avatars(worldId: string, branchId: string): Array<{ userId: string; position: [number, number, number] }>;
  /** Move avatars a new build ended up covering to the given safe spots (draft rooms of the branch). Returns how many moved. */
  relocate(worldId: string, branchId: string, moves: ReadonlyArray<{ userId: string; position: readonly number[] }>): number;
  /** Graceful stop: notify, flush commits, close rooms (reconnect hint), stop the transport. */
  shutdown(): Promise<void>;
}

/**
 * Attach Colyseus to the API's HTTP server.
 *
 * Routing decision (/matchmake): we never call `Server.listen()` / `serverless()`. Both bind
 * Colyseus' HTTP router, which takes over the server's request listener (its own CORS on every
 * response, 204 for every OPTIONS) and exposes `POST /matchmake/*` — a second, unauthenticated way
 * to reserve seats. Instead only the WebSocket transport is attached (it hooks `upgrade`), the
 * matchmaker is started with `accept()`, and seats are reserved exclusively by the REST room-ticket
 * endpoint through {@link RoomGateway.reserveSeat} (server-side `matchMaker.joinOrCreate`).
 * `/matchmake/*` therefore falls through to Express and 404s.
 */
export async function attachRooms(
  httpServer: http.Server,
  deps: { db: Db; ticketKey: Buffer; services: WorldServices; logger: Logger; config?: Partial<RoomRuntimeConfig> },
): Promise<RoomsHandle> {
  const config: RoomRuntimeConfig = { ...DEFAULT_ROOM_CONFIG, ...(deps.config ?? {}) };
  const runtime: RoomRuntime = {
    db: deps.db,
    ticketKey: deps.ticketKey,
    services: deps.services,
    logger: deps.logger.child({ part: "rooms" }),
    config,
    replay: createTicketReplayGuard(),
    rooms: new Map(),
  };
  current = runtime;
  // Imported lazily so the room class (and Rapier) load only when rooms are attached.
  const { WorldRoom } = await import("./world-room.js");
  const transport = new WebSocketTransport({ server: httpServer, maxPayload: config.maxPayloadBytes, pingInterval: 5_000, pingMaxRetries: 3 });
  // The HTTP server belongs to the API: closing the transport must not close it.
  (transport as unknown as { shouldShutdownServer: boolean }).shouldShutdownServer = false;
  const server = new Server({ transport, greet: false, gracefullyShutdown: false });
  server.define("world", WorldRoom).filterBy(["roomKey"]);
  await matchMaker.accept();

  // Reservations are serialized per room key: Colyseus's own joinOrCreate lock times out when
  // room creation (disk load + physics) is slow, and two concurrent first tickets could then
  // create two rooms for one branch. Queueing behind the in-flight reservation guarantees one.
  const reserving = new Map<string, Promise<void>>();
  const serialize = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (reserving.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    reserving.set(key, settled);
    void settled.then(() => {
      if (reserving.get(key) === settled) reserving.delete(key);
    });
    return run;
  };

  const direct: RoomGateway = {
    async reserveSeat({ ticket, claims, target, partyId }: { ticket: string; claims: ServerRoomTicketClaims; target: RoomTicketTarget; partyId?: string }): Promise<SeatReservation> {
      const roomKey = roomKeyFor(target, claims.worldId, claims.branchId, partyId);
      const options = {
        roomKey,
        worldId: claims.worldId,
        branchId: claims.branchId,
        target: target.kind,
        releaseId: target.kind === "release" ? target.releaseId : null,
      };
      try {
        const r = await matchMaker.joinOrCreate("world", options, createAuthContext({ headers: {}, token: ticket }));
        return { name: r.name, sessionId: r.sessionId, roomId: r.roomId, ...(r.processId ? { processId: r.processId } : {}), ...(r.publicAddress ? { publicAddress: r.publicAddress } : {}), ...(r.reconnectionToken ? { reconnectionToken: r.reconnectionToken } : {}) };
      } catch (err) {
        if ((err as { code?: number }).code === LEASE_UNAVAILABLE_CODE) throw new LeaseUnavailableError(claims.worldId, claims.branchId, null, null);
        throw err;
      }
    },
    async reconnect({ userId, reconnectionToken }: { userId: string; reconnectionToken: string }): Promise<SeatReservation | null> {
      const [roomId, token] = reconnectionToken.split(":");
      if (!roomId || !token) return null;
      const live = runtime.rooms.get(roomId);
      if (!live || live.reconnectOwner(token) !== userId) return null;
      try {
        const r = await matchMaker.reconnect(roomId, { reconnectionToken: token });
        return { name: r.name, sessionId: r.sessionId, roomId: r.roomId, reconnectionToken: token, ...(r.processId ? { processId: r.processId } : {}), ...(r.publicAddress ? { publicAddress: r.publicAddress } : {}) };
      } catch {
        return null;
      }
    },
    rooms(worldId: string, branchId?: string): RoomInfo[] {
      return [...runtime.rooms.values()].map((r) => r.info()).filter((i) => i.worldId === worldId && (branchId === undefined || i.branchId === branchId));
    },
  };
  const gateway: RoomGateway = {
    ...direct,
    reserveSeat: (args) => serialize(roomKeyFor(args.target, args.claims.worldId, args.claims.branchId, args.partyId), () => direct.reserveSeat(args)),
  };

  let stopping: Promise<void> | null = null;
  return {
    gateway,
    config,
    avatars(worldId, branchId) {
      const out: Array<{ userId: string; position: [number, number, number] }> = [];
      for (const r of runtime.rooms.values()) {
        const i = r.info();
        if (i.worldId !== worldId || i.branchId !== branchId || i.target.kind !== "draft") continue;
        out.push(...(r.avatars?.() ?? []));
      }
      return out;
    },
    relocate(worldId, branchId, moves) {
      let n = 0;
      for (const r of runtime.rooms.values()) {
        const i = r.info();
        if (i.worldId !== worldId || i.branchId !== branchId || i.target.kind !== "draft") continue;
        for (const m of moves) if (m.position.length >= 3 && m.position.every(Number.isFinite) && r.relocateUser?.(m.userId, m.position)) n++;
      }
      return n;
    },
    shutdown() {
      stopping ??= (async () => {
        await Promise.all([...runtime.rooms.values()].map((r) => r.shutdown("server shutting down").catch(() => undefined)));
        await matchMaker.gracefullyShutdown().catch(() => undefined);
        transport.shutdown();
        if (current === runtime) current = null;
      })();
      return stopping;
    },
  };
}
