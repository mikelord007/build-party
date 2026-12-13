import type { BranchHostRegistry } from "./commit/registry.js";
import type { RoomBus } from "./rooms/bus.js";
import type { DiskWorldStorage } from "./storage/disk-storage.js";
import type { ServerPrefabs } from "./world/prefabs.js";
import type { WorldCreatedHook } from "./world/starter.js";
import type { SeatReservation, RoomTicketTarget } from "@buildparty/protocol";
import type { ServerRoomTicketClaims } from "./auth/room-ticket.js";

/** Tick statistics of a live room (simulation loop), for "Behind the world". */
export interface TickStats {
  hz: number;
  patchRateMs: number;
  ticks: number;
  meanMs: number;
  p95Ms: number;
  maxMs: number;
  players: number;
  connected: number;
}

export interface RoomInfo {
  roomId: string;
  roomKey: string;
  worldId: string;
  branchId: string;
  target: RoomTicketTarget;
  players: { userId: string; name: string; role: string; connected: boolean }[];
  tick: TickStats;
}

/** What the HTTP API needs from the realtime layer. */
export interface RoomGateway {
  /**
   * Find-or-create THE room for a draft branch (or the party room of a release) and reserve a seat
   * for the verified ticket. Concurrent calls converge on one room (matchmaker creation lock).
   */
  reserveSeat(input: { ticket: string; claims: ServerRoomTicketClaims; target: RoomTicketTarget; partyId?: string }): Promise<SeatReservation>;
  rooms(worldId: string, branchId?: string): RoomInfo[];
  /** Reserve the dropped seat for its own user inside the grace window; null when expired / not theirs. */
  reconnect(input: { userId: string; reconnectionToken: string }): Promise<SeatReservation | null>;
}

/** World content services (storage, commits, rooms). Absent in API-only test setups. */
export interface WorldServices {
  storage: DiskWorldStorage;
  registry: BranchHostRegistry;
  prefabs: ServerPrefabs;
  bus: RoomBus;
  /** Called after revision 1 (starter world) is durable; default no-op. */
  onWorldCreated?: WorldCreatedHook;
  /** Set once Colyseus is attached. */
  rooms: RoomGateway | null;
}
