/**
 * One live seat in a world room, kept alive across network trouble.
 *
 * - Joining: `POST /api/worlds/:id/room-ticket` reserves the seat server-side; the client only
 *   consumes the reservation over `${origin}/rooms/<processId>/<roomId>` (same origin: the server's
 *   WebSocket transport, proxied by Vite in development).
 * - Every new Colyseus Room object gets its handlers registered exactly once (`onRoom`), so StrictMode
 *   double mounts, remounts and reconnects never double-register.
 * - Drops: the SDK's own auto-reconnect is off (it needs `/matchmake`, and we want one code path).
 *   Inside the server's grace window we reconnect the SAME seat through `POST /api/rooms/reconnect`;
 *   after it (or on `shuttingDown` / `leaseLost` / 4001 / 4409) we take a fresh ticket and the room
 *   sends a full snapshot. Browser offline events close the socket and wait for `online`.
 * - 4403 (removed from the world) ends the session.
 */
import { Client, type Room } from "@colyseus/sdk";
import type { ApiClient } from "../lib/api";
import { ApiError } from "../lib/api";

export type ConnStatus = "connecting" | "live" | "reconnecting" | "offline" | "rejoining" | "ended";

export interface RoomHandlers {
  /** A new Room object is live: register state callbacks. `sameSeat` = reconnected into the old seat. */
  onRoom(room: Room, info: { sameSeat: boolean; role: string }): void;
  onMessage(type: string, payload: unknown): void;
  onStatus(status: ConnStatus, detail: string | null): void;
}

export const CLOSE = { consented: 4000, shutdown: 4001, abuse: 4002, removed: 4403, leaseLost: 4409, dropped: 4010 } as const;

export class RoomConnection {
  private client: Client;
  private current: Room | null = null;
  private disposed = false;
  private status: ConnStatus = "connecting";
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDropAt = 0;
  private recovering = false;
  private readonly offs: (() => void)[] = [];
  /** Wire counters (bytes and messages, both directions) for diagnostics. */
  readonly wire = { up: 0, down: 0, upMsgs: 0, downMsgs: 0, joins: 0, reconnects: 0, rejoins: 0 };
  /** Server grace window in ms (after which the seat is gone and a fresh ticket is needed). */
  graceMs = 20_000;
  role: string = "spectator";

  constructor(
    private readonly api: ApiClient,
    readonly worldId: string,
    private readonly handlers: RoomHandlers,
  ) {
    this.client = new Client(`${location.origin}/rooms`);
    const online = () => {
      if (this.status === "offline") void this.recover("online");
    };
    const offline = () => {
      if (this.disposed) return;
      this.setStatus("offline", "You're offline. Changes wait until you're back.");
      // Close our side now so the server starts the grace window (non-consented: seat is kept).
      try {
        this.current?.connection.close(CLOSE.dropped, "offline");
      } catch {
        /* already closed */
      }
    };
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    this.offs.push(() => window.removeEventListener("online", online), () => window.removeEventListener("offline", offline));
  }

  get room(): Room | null {
    return this.current;
  }
  get sessionId(): string | null {
    return this.current?.sessionId ?? null;
  }
  get connStatus(): ConnStatus {
    return this.status;
  }

  private setStatus(s: ConnStatus, detail: string | null = null): void {
    if (this.status === s && detail === null) return;
    this.status = s;
    this.handlers.onStatus(s, detail);
  }

  /** First join (throws ApiError on ticket refusal: forbidden, notFound...). */
  async start(): Promise<void> {
    this.setStatus("connecting");
    await this.join(false);
  }

  private async join(rejoin: boolean): Promise<void> {
    const t = await this.api.roomTicket(this.worldId);
    if (!t.reservation) throw new ApiError("server", "This server runs without live rooms.");
    if (this.disposed) return;
    this.role = t.role;
    const room = await this.client.consumeSeatReservation(t.reservation as never);
    if (this.disposed) {
      void room.leave(true);
      return;
    }
    this.wire.joins++;
    if (rejoin) this.wire.rejoins++;
    this.attach(room, false);
  }

  private attach(room: Room, sameSeat: boolean): void {
    this.current = room;
    room.reconnection.enabled = false;
    // Wire accounting (after the handshake; the join itself is a few hundred bytes).
    const conn = room.connection as unknown as { send: (d: Uint8Array) => void; events: { onmessage?: (e: MessageEvent) => void } };
    const send = conn.send.bind(conn);
    conn.send = (d: Uint8Array) => {
      this.wire.up += d.byteLength;
      this.wire.upMsgs++;
      send(d);
    };
    const recv = conn.events.onmessage;
    conn.events.onmessage = (e: MessageEvent) => {
      const d = e.data as ArrayBuffer | Uint8Array | string;
      this.wire.down += typeof d === "string" ? d.length : d.byteLength;
      this.wire.downMsgs++;
      recv?.call(conn.events, e);
    };
    room.onMessage("*", (type, payload) => {
      if (this.current === room && typeof type === "string") this.handlers.onMessage(type, payload);
    });
    room.onLeave((code) => {
      if (this.current !== room) return;
      this.onClosed(code);
    });
    room.onError((code, message) => console.warn("room error", code, message));
    this.handlers.onRoom(room, { sameSeat, role: this.role });
    this.setStatus("live");
  }

  private onClosed(code: number): void {
    if (this.disposed) return;
    if (code === CLOSE.consented || code === 1000) return;
    if (code === CLOSE.removed) {
      this.current = null;
      this.setStatus("ended", "You were removed from this world.");
      return;
    }
    if (code === CLOSE.abuse) {
      this.current = null;
      this.setStatus("ended", "The connection was closed after too many malformed messages.");
      return;
    }
    if (code === CLOSE.shutdown || code === CLOSE.leaseLost) {
      this.lastDropAt = 0; // seat is gone: fresh ticket
      this.setStatus("rejoining", code === CLOSE.shutdown ? "The server is restarting. Rejoining…" : "This world moved to another server. Rejoining…");
      this.schedule(1500);
      return;
    }
    this.lastDropAt = Date.now();
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setStatus("offline", "You're offline. Changes wait until you're back.");
      return;
    }
    this.setStatus("reconnecting", "Connection lost. Reconnecting…");
    this.schedule(250);
  }

  private schedule(ms: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.recover("timer");
    }, ms);
  }

  /** Reconnect into the old seat while the grace window lasts, else rejoin with a fresh ticket. */
  private async recover(_why: string): Promise<void> {
    if (this.disposed || this.recovering) return;
    this.recovering = true;
    try {
      const old = this.current;
      const withinGrace = this.lastDropAt > 0 && Date.now() - this.lastDropAt < this.graceMs - 1000;
      if (old && withinGrace && old.reconnectionToken) {
        this.setStatus("reconnecting", "Reconnecting…");
        try {
          const r = await this.api.roomReconnect(old.reconnectionToken);
          if (this.disposed) return;
          const room = await this.client.consumeSeatReservation(r.reservation as never);
          if (this.disposed) {
            void room.leave(true);
            return;
          }
          this.wire.reconnects++;
          this.lastDropAt = 0;
          this.attach(room, true);
          return;
        } catch (err) {
          if (err instanceof ApiError && err.kind === "offline") {
            this.setStatus("offline", "You're offline. Changes wait until you're back.");
            this.schedule(2000);
            return;
          }
          // Seat gone (grace over, room restarted): fall through to a fresh join.
        }
      }
      this.setStatus("rejoining", "Rejoining the world…");
      try {
        this.current = null;
        await this.join(true);
      } catch (err) {
        if (err instanceof ApiError && (err.kind === "forbidden" || err.kind === "notFound" || err.kind === "unauthorised")) {
          this.setStatus("ended", err.kind === "unauthorised" ? "Your session ended. Open the invite link again to rejoin." : "You no longer have access to this world.");
          return;
        }
        this.setStatus(navigator.onLine === false ? "offline" : "rejoining", navigator.onLine === false ? "You're offline. Changes wait until you're back." : "Still trying to reach the server…");
        this.schedule(2500);
      }
    } finally {
      this.recovering = false;
    }
  }

  send(type: string, payload: unknown): boolean {
    const r = this.current;
    if (!r || this.status !== "live" || !r.connection.isOpen) return false;
    r.send(type, payload);
    return true;
  }

  /** Test hook: drop the socket without consent (the server keeps the seat for the grace window). */
  simulateDrop(): void {
    try {
      this.current?.connection.close(CLOSE.dropped, "simulated drop");
    } catch {
      /* ignore */
    }
  }

  /**
   * Multi-tab "Play here" (gameplay client): join with a fresh ticket, which makes this tab's new
   * seat the active one, then leave the passive seat.
   */
  async takeOver(): Promise<void> {
    if (this.disposed || this.recovering) return;
    const old = this.current;
    this.recovering = true;
    try {
      this.current = null;
      this.setStatus("rejoining", "Taking control in this tab…");
      await this.join(true);
      if (old) void old.leave(true).catch(() => undefined);
    } catch {
      this.current = old;
      this.setStatus(old?.connection.isOpen ? "live" : "rejoining", null);
      if (!old?.connection.isOpen) this.schedule(1500);
    } finally {
      this.recovering = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const o of this.offs.splice(0)) o();
    const r = this.current;
    this.current = null;
    if (r) void r.leave(true).catch(() => undefined);
  }
}
