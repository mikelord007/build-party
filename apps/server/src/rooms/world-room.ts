import { performance } from "node:perf_hooks";
import {
  type AppliedOperation,
  type AttributedProposal,
  type Change,
  type ClientMessageType,
  CLIENT_RATE_LIMITS,
  type ConflictPerson,
  type ConflictReport,
  can,
  createId,
  flightGrantFor,
  getEntity,
  isPendingEntity,
  type Proposal,
  parseClientMessage,
  type PlayerProfileUpdate,
  planRedo,
  planUndo,
  type ResolutionChoice,
  type Role,
  type SnapshotAsset,
  type WorldSnapshot,
  type WorldState,
  worldTransform,
} from "@buildparty/protocol";
import {
  type CharacterState,
  canFly,
  createCharacterState,
  DEFAULT_CHARACTER_PARAMS,
  type DynamicObject,
  InputValidator,
  KCC_OFFSET,
  type MoveInput,
  PhysicsWorld,
  respawnCharacter,
  stepCharacter,
  teleportCharacter,
  TriggerTracker,
} from "@buildparty/simulation";
import type { WorldDisk } from "@buildparty/archil";
import { SdkGameplay, seedFromString } from "../gameplay/sdk-gameplay.js";
import { type Client, Room, ServerError } from "@colyseus/core";
import { verifyRoomTicket, type ServerRoomTicketClaims } from "../auth/room-ticket.js";
import { resolveReleaseAccess, resolveWorldAccess } from "../worlds/authorize.js";
import type { OpResult, StoredCommitResult } from "../commit/commit-service.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import type { BranchEvent, BranchHost } from "../commit/registry.js";
import type { RoomInfo, TickStats } from "../services.js";
import { loadWorldState } from "../world/codec.js";
import { loadReleaseContent } from "../publish/loader.js"; // --- branching/publish
import type { WorldBusEvent } from "./bus.js";
import type { GameplayHost, RoundRecord, RoundView } from "./gameplay.js";
import { CollisionMeshCache } from "./collision-meshes.js";
import { ReservationBook, type Reservation } from "./reservations.js";
import { spawnYawFor } from "./spawn-facing.js";
import { LEASE_UNAVAILABLE_CODE, type LiveRoom, ROOM_CLOSE, type RoomRuntime, roomRuntime } from "./runtime.js";
import { DynamicObjectState, EnvironmentSummary, JobSummaryState, PLAYER_FLAGS, PlayerState, ReservationState, RoomState, RoundSummary, ScoreState } from "./schema.js";

type InputMsg = { seq: number; dt: number; move: [number, number]; yawDeg: number; jump: boolean; sprint: boolean; flyUp: boolean; flyDown: boolean; interact: boolean; flyVertical?: number; flyHover?: boolean };

interface CreateOptions {
  roomKey: string;
  worldId: string;
  branchId: string;
  target: "draft" | "release";
  releaseId: string | null;
}

interface PendingConflict {
  proposal: Proposal;
  report: ConflictReport;
  at: number;
}

class Bucket {
  private tokens: number;
  private last = performance.now();
  constructor(
    private readonly perSec: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }
  take(): boolean {
    const now = performance.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSec);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** One seat: survives a reconnect (same sessionId) within the grace window. */
interface Seat {
  client: Client;
  sessionId: string;
  claims: ServerRoomTicketClaims;
  userId: string;
  role: Role;
  char: CharacterState;
  validator: InputValidator;
  queue: InputMsg[];
  budget: number;
  lastInputAt: number;
  /** Last validated input (held through short input gaps, see {@link gapInput}); null = none yet. */
  lastInput: MoveInput | null;
  connected: boolean;
  kicked: boolean;
  /** Highest revision whose authored state this client has (snapshot or delivered delta). */
  sentRevision: number;
  buckets: Map<string, Bucket>;
  strikes: number[];
  conflicts: Map<string, PendingConflict>;
  rejectedInputs: number;
  /**
   * Multi-seat: one player identity per user per room. Exactly one seat of a user is active (it
   * owns the avatar in `state.players`, the physics character and the gameplay player); the
   * newest tab takes over, older tabs become passive viewers (`server.notice` "openedElsewhere").
   */
  active: boolean;
}

const NEUTRAL = { move: [0, 0] as [number, number], jump: false, sprint: false, flyUp: false, flyDown: false };
/** No client input for this long: the room simulates gap steps itself (see `gapInput`). */
const INPUT_GAP_MS = 150;
/** Riders / flyers: the last input is held in full until this gap ... */
const INPUT_HOLD_MS = 500;
/** ... then its move axes decay linearly to neutral over this long (flight controls never decay). */
const INPUT_DECAY_MS = 300;
const NO_RECONNECT_CODES = new Set<number>([ROOM_CLOSE.shutdown, ROOM_CLOSE.abuse, ROOM_CLOSE.removed, ROOM_CLOSE.leaseLost, 1009]);

/**
 * THE realtime room for one draft branch (`draft:<world>:<branch>`) or one party of a published
 * release (`release:<release>:<party>`). Identity and role come only from the verified room ticket.
 * Authored entities travel as a `world.snapshot` at join plus ordered `edit.committed` deltas; the
 * synced schema state holds only players, dynamic objects and small summaries.
 */
export class WorldRoom extends Room<{ state: InstanceType<typeof RoomState> }> implements LiveRoom {
  private rt!: RoomRuntime;
  private opts!: CreateOptions;
  private host: BranchHost | null = null;
  /** Release rooms: the immutable published state. */
  private releaseState: WorldState | null = null;
  private releaseSnapshot: Omit<WorldSnapshot, "state"> | null = null;
  /** Release rooms: the world disk the release was loaded from (behaviour blobs). */
  private releaseDisk: WorldDisk | null = null;
  private physics!: PhysicsWorld;
  private meshes!: CollisionMeshCache;
  private triggers = new TriggerTracker();
  private gameplay!: GameplayHost;
  private reservations = new ReservationBook();
  private seats = new Map<string, Seat>();
  private unsubscribe: (() => void)[] = [];
  private tickTimes: number[] = [];
  private tickCount = 0;
  private dropRevision = new Map<string, number>();
  private closing = false;
  private people = new Map<string, ConflictPerson>();
  /** World owner (holder of the round host lock); null until known. */
  private ownerId: string | null = null;
  /** Server epoch ms of the last host-lock change (room creation until then). */
  private hostLockAt = Date.now();
  /** Test seam: drop the next N `edit.committed` deliveries to a session (gap simulation). */
  dropNextDeliveries = new Map<string, number>();

  // ------------------------------------------------------------------------------- auth

  /**
   * Runs inside `matchMaker.joinOrCreate` (called only by the REST room-ticket endpoint): verify the
   * HMAC ticket against the room it is for, and refuse a replayed ticket id. The returned claims
   * become `client.auth`; nothing the client sends later can change identity or role.
   */
  static override async onAuth(token: string, options: CreateOptions): Promise<ServerRoomTicketClaims> {
    const rt = roomRuntime();
    const v = verifyRoomTicket(token, rt.ticketKey, {
      worldId: options.worldId,
      branchId: options.branchId,
      releaseId: options.target === "release" ? options.releaseId : null,
    });
    if (!v.ok) throw new ServerError(4401, `room ticket rejected: ${v.reason}`);
    // The matchmaking key must be the one this ticket's target maps to (no cross-room seat).
    const expectedKey = options.target === "release" ? `release:${options.releaseId}:` : `draft:${options.worldId}:${options.branchId}`;
    if (options.target === "release" ? !options.roomKey?.startsWith(expectedKey) : options.roomKey !== expectedKey) throw new ServerError(4403, "room ticket rejected: wrongRoom");
    if (!rt.replay.consume(v.claims.jti, v.claims.exp)) throw new ServerError(4401, "room ticket already used");
    return v.claims;
  }

  // ------------------------------------------------------------------------------- lifecycle

  override async onCreate(options: CreateOptions): Promise<void> {
    this.rt = roomRuntime();
    this.opts = options;
    const cfg = this.rt.config;
    this.patchRate = cfg.patchRateMs;
    this.maxMessagesPerSecond = cfg.maxMessagesPerSecond;
    this.seatReservationTimeout = cfg.seatReservationSec;
    this.autoDispose = true;
    const services = this.rt.services;

    let state: WorldState;
    if (options.target === "draft") {
      try {
        this.host = await services.registry.acquire(options.worldId, options.branchId);
      } catch (err) {
        if (err instanceof LeaseUnavailableError) throw Object.assign(new Error(err.message), { code: LEASE_UNAVAILABLE_CODE });
        throw err;
      }
      state = this.host.service.state;
    } else {
      const loaded = await this.loadRelease(options);
      state = loaded.state;
      this.releaseState = state;
      this.releaseSnapshot = loaded.snapshot;
      this.releaseDisk = loaded.disk;
    }

    // meshProxy colliders (e.g. race-track surface / barriers) load from the world disk; until then
    // the physics world uses bounds boxes, and re-syncs once a mesh arrives.
    this.meshes = new CollisionMeshCache(
      () => this.host?.service.disk ?? this.releaseDisk,
      () => this.resyncPhysics(),
      (err) => this.rt.logger.warn("collision mesh load failed", { err, roomId: this.roomId }),
    );
    try {
      this.physics = await PhysicsWorld.create({ isGhost: isPendingEntity, timestep: 1 / cfg.tickHz, resolveMesh: this.meshes.resolve });
      // Honours pending entities, collision.kinematic and environment.lakeFrozen (true/false/auto).
      this.physics.syncFromWorldState(state);
      this.physics.flush();
    } catch (err) {
      if (this.host) await services.registry.release(this.host).catch(() => undefined);
      this.host = null;
      throw err;
    }

    // The world owner holds the round host lock (best effort; a joining owner seat also sets it).
    this.ownerId = await this.rt.db
      .query<{ ownerId: string }>(`SELECT owner_id AS "ownerId" FROM worlds WHERE id = $1`, [options.worldId])
      .then((r) => r.rows[0]?.ownerId ?? null)
      .catch(() => null);

    const s = new RoomState();
    s.worldId = options.worldId;
    s.branchId = options.branchId;
    s.target = options.target;
    s.tick = 0;
    this.state = s;
    this.writeRevision();
    this.writeEnvironment(state);
    // --- gameplay (game-sdk) ---
    this.gameplay = new SdkGameplay({
      state,
      physics: this.physics,
      tickHz: cfg.tickHz,
      seed: seedFromString(options.roomKey),
      // A published game has no builders in the room: let any player start the round.
      openRounds: options.target === "release",
      loadBehaviour: async (ref) => {
        const disk = this.host?.service.disk ?? this.releaseDisk;
        if (!disk) return null;
        return disk.getBlob(ref, "behaviour").catch(() => null);
      },
      onError: (err) => this.rt.logger.warn("behaviour load failed", { err, roomId: this.roomId }),
      log: (msg, fields) => this.rt.logger.info(msg, { ...fields, roomId: this.roomId }),
      api: {
        now: () => Date.now(),
        broadcast: (type, payload) => this.broadcast(type, payload),
        sendToUser: (userId, type, payload) => this.sendToUser(userId, type, payload),
        sendToBuilders: (type, payload) => {
          for (const s of this.seats.values()) if (s.connected && can(s.role, "edit")) s.client.send(type, payload);
        },
        setRound: (r) => this.writeRound(r),
        setDynamic: (list) => this.writeDynamic(list),
        environmentChanged: () => this.writeEnvironment(this.world),
        recordRound: (r) => void this.recordRound(r),
        rulesChanged: (v) => {
          this.writeEnvironment(this.world);
          this.broadcast("round.rules", v);
        },
        hostLockChanged: () => {
          this.hostLockAt = Date.now();
          this.broadcast("round.hostLock", this.hostLockMessage());
        },
      },
    });

    if (this.host) this.unsubscribe.push(this.host.subscribe((e) => this.onBranchEvent(e)));
    this.unsubscribe.push(services.bus.subscribe((e) => this.onBusEvent(e)));
    this.onMessage("*", (client: Client, type: string | number, message: unknown) => this.onAnyMessage(client, String(type), message));
    this.setFixedTimestep((ctx) => this.tick(ctx.dt), cfg.tickHz);
    this.rt.rooms.set(this.roomId, this);
  }

  private async loadRelease(o: CreateOptions): Promise<{ state: WorldState; snapshot: Omit<WorldSnapshot, "state">; disk: WorldDisk }> {
    // --- branching/publish: scrubbed release revision (legacy rows: the pinned draft revision).
    const row = o.releaseId ? await loadReleaseContent(this.rt.db, this.rt.services.storage, o.releaseId) : null;
    if (!row) throw new Error("release not found");
    const { disk, manifest, manifestHash } = row;
    // --- end branching/publish
    const { state } = await loadWorldState(disk, manifest);
    return {
      state,
      disk,
      snapshot: {
        revision: row.revision,
        revisionId: row.revisionId,
        manifestHash,
        terrainHeights: manifest.terrain.heights,
        assets: manifest.assets.filter((a) => a.kind !== "snapshot").map((a) => ({ hash: a.hash, kind: a.kind, bytes: a.bytes })),
      },
    };
  }

  private get world(): WorldState {
    return this.host ? this.host.service.state : (this.releaseState as WorldState);
  }

  private snapshot(): WorldSnapshot {
    if (!this.host) return { ...(this.releaseSnapshot as Omit<WorldSnapshot, "state">), state: this.world };
    const svc = this.host.service;
    const head = svc.head;
    const assets: SnapshotAsset[] = svc.headAssets().map((a) => ({ hash: a.hash, kind: a.kind, bytes: a.bytes }));
    return { revision: head.revision, revisionId: head.revisionId, manifestHash: head.manifestHash, state: svc.state, terrainHeights: svc.heightsHash, assets };
  }

  override async onJoin(client: Client): Promise<void> {
    const claims = client.auth as ServerRoomTicketClaims | undefined;
    // Defence in depth: Colyseus skips the static onAuth when a seat is reserved without an auth
    // context; such a seat must never become a player.
    if (!claims || typeof claims.sub !== "string" || claims.worldId !== this.opts.worldId) throw new ServerError(4401, "room ticket required");
    const existing = this.seats.get(client.sessionId);
    if (existing) {
      existing.client = client;
      return;
    }
    // The seat was reserved when the ticket was minted; access may have changed since (removed,
    // demoted, release unpublished). Re-check NOW so a stale reservation never seats a removed
    // member, and the seat gets the CURRENT role (not the one frozen in the ticket).
    const current = await this.currentRole(claims);
    if (!current) throw new ServerError(4403, "room ticket rejected: no longer allowed in this world");
    if (this.closing) throw new ServerError(4001, "room is closing");
    // Multi-seat (same user in another tab): the new seat takes over the user's single player
    // identity where the previous seat left it (position, mount); the previous seat goes passive.
    const prev = this.activeSeatOf(claims.sub);
    const spawn: [number, number, number] = prev ? [prev.char.position[0], prev.char.position[1], prev.char.position[2]] : this.spawnSpot();
    const seat: Seat = {
      client,
      sessionId: client.sessionId,
      claims,
      userId: claims.sub,
      role: current,
      // A first appearance faces the world's builds (else the village site), never into a slope.
      char: prev ? { ...prev.char } : createCharacterState(spawn, spawnYawFor(this.world, spawn)),
      validator: new InputValidator({ tickDt: 1 / this.rt.config.tickHz, maxLead: this.rt.config.maxInputLeadSec }),
      queue: [],
      budget: 0,
      lastInputAt: Date.now(),
      lastInput: null,
      connected: true,
      kicked: false,
      sentRevision: -1,
      buckets: new Map(),
      strikes: [],
      conflicts: new Map(),
      rejectedInputs: 0,
      active: true,
    };
    if (prev) this.deactivateSeat(prev);
    this.seats.set(client.sessionId, seat);
    this.people.set(seat.userId, { displayName: claims.displayName, colour: claims.avatarColour });
    this.physics.setCharacter(client.sessionId, seat.char);
    const p = this.newPlayerState(seat);
    // An existing gameplay player (other tab) is kept as is: same scores, team, round membership.
    this.gameplay.addPlayer(seat.userId, seat.role, spawn);
    this.writePlayer(p, seat);
    this.state.players.set(client.sessionId, p);
    // Sent just after the join handshake so SDK clients have registered their handlers (messages
    // for unregistered types are dropped client-side). A client can always ask again with
    // `world.resync { knownRevision: null }`.
    this.clock.setTimeout(() => {
      if (seat.sentRevision === -1 && seat.connected && this.seats.get(seat.sessionId) === seat) {
        this.sendSnapshot(seat);
        // Late joiners: round stage + scores are in synced state; personal views, the round's
        // active rules (`round.rules`) and the host lock come as messages.
        this.gameplay.sendJoinViews(seat.userId, can(seat.role, "edit"));
        seat.client.send("round.hostLock", this.hostLockMessage());
      }
    }, 50);
  }

  /**
   * The joiner's access right now (null = none): draft rooms use world membership / visibility,
   * release rooms the release's play access (always `player`). Same rules as the REST ticket routes.
   */
  private async currentRole(claims: ServerRoomTicketClaims): Promise<Role | null> {
    if (this.opts.target === "release") {
      const r = this.opts.releaseId ? await resolveReleaseAccess(this.rt.db, this.opts.releaseId, claims.sub) : null;
      return r ? r.role : null;
    }
    if (claims.branchId !== this.opts.branchId) return null;
    const a = await resolveWorldAccess(this.rt.db, this.opts.worldId, claims.sub);
    return a ? a.role : null;
  }

  private newPlayerState(seat: Seat): InstanceType<typeof PlayerState> {
    const claims = seat.claims;
    const p = new PlayerState();
    p.userId = seat.userId;
    p.name = claims.displayName;
    p.colour = claims.avatarColour;
    p.body = claims.avatar.body;
    p.hat = claims.avatar.hat;
    p.face = claims.avatar.face;
    p.role = seat.role;
    p.surface = "air";
    p.mountId = "";
    p.teleports = 0;
    p.lastSeq = 0;
    p.connected = seat.connected;
    return p;
  }

  /** The user's active seat (connected or within its reconnect grace), if any. */
  private activeSeatOf(userId: string): Seat | null {
    for (const s of this.seats.values()) if (s.userId === userId && s.active && !s.kicked) return s;
    return null;
  }

  /** Another tab of the same user took over: this seat becomes a passive viewer. */
  private deactivateSeat(s: Seat): void {
    s.active = false;
    s.queue = [];
    this.state.players.delete(s.sessionId);
    this.physics.removeCharacter(s.sessionId);
    if (s.connected) s.client.send("server.notice", { code: "openedElsewhere", message: "You opened this world in another tab; that tab now controls your player. Rejoin here to take control back." });
  }

  /** The active seat left for good: the user's newest remaining seat takes the player over. */
  private promoteSeat(from: Seat): void {
    let next: Seat | null = null;
    for (const s of this.seats.values()) if (s.userId === from.userId && !s.kicked) next = s; // insertion order: newest last
    if (!next || next.active) return;
    next.active = true;
    next.queue = [];
    next.lastInput = null;
    next.char = { ...from.char };
    this.physics.setCharacter(next.sessionId, next.char);
    const p = this.newPlayerState(next);
    this.writePlayer(p, next);
    this.state.players.set(next.sessionId, p);
    if (next.connected) {
      this.gameplay.setConnected(next.userId, true);
      next.client.send("server.notice", { code: "seatActive", message: "This tab controls your player again." });
    }
  }

  private sendSnapshot(seat: Seat): void {
    const snap = this.snapshot();
    // Per-user undo/redo depth (persisted on the branch, so it survives a refresh).
    const undo = this.host ? this.host.service.undoDepth(seat.userId) : null;
    seat.client.send("world.snapshot", undo ? { ...snap, undo: { ...undo, undoLabel: undo.undoLabel?.slice(0, 200) ?? null, redoLabel: undo.redoLabel?.slice(0, 200) ?? null } } : snap);
    seat.sentRevision = snap.revision;
  }

  /** Free spot near the meeting point: rings around the spawn, skipping occupied / blocked spots. */
  private spawnSpot(): [number, number, number] {
    const base = this.physics.safeSpawn();
    const others = [...this.seats.values()].map((s) => s.char.position);
    const size = DEFAULT_CHARACTER_PARAMS;
    for (let i = 0; i < 40; i++) {
      const r = i === 0 ? 0 : 1.6 + 0.9 * Math.floor((i - 1) / 8);
      const a = i * 2.399963; // golden angle
      const x = base[0] + Math.cos(a) * r;
      const z = base[2] + Math.sin(a) * r;
      const hit = this.physics.raycast([x, base[1] + 8, z], [0, -1, 0], 24);
      const y = (hit ? hit.point[1] : base[1]) + KCC_OFFSET;
      const p: [number, number, number] = [x, y, z];
      if (others.some((o) => Math.hypot(o[0] - x, o[2] - z) < 1.2)) continue;
      if (!this.physics.isCapsuleFree(p, size)) continue;
      if (this.physics.isUnsafe(p)) continue;
      return p;
    }
    return [base[0], base[1], base[2]];
  }

  override async onDrop(client: Client, code?: number): Promise<void> {
    const seat = this.seats.get(client.sessionId);
    if (!seat || seat.kicked || this.closing || (code !== undefined && NO_RECONNECT_CODES.has(code))) return;
    seat.connected = false;
    const p = this.state.players.get(client.sessionId);
    if (p) p.connected = false;
    // A dropped rider is released safely (never stranded mid-air) unless another seat plays on.
    if (!this.primarySeat(seat.userId)) this.gameplay.setConnected(seat.userId, false);
    this.dropRevision.set(client.sessionId, seat.sentRevision);
    await this.allowReconnection(client, this.rt.config.reconnectGraceSec).catch(() => undefined);
  }

  override onReconnect(client: Client): void {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    seat.client = client;
    seat.connected = true;
    seat.queue = [];
    seat.lastInputAt = Date.now();
    seat.lastInput = null;
    const p = this.state.players.get(client.sessionId);
    if (p) p.connected = true;
    if (seat.active) this.gameplay.setConnected(seat.userId, true);
    else client.send("server.notice", { code: "openedElsewhere", message: "You opened this world in another tab; that tab now controls your player. Rejoin here to take control back." });
    // Catch up on authored changes missed while disconnected (ordered deltas, or a snapshot).
    const from = this.dropRevision.get(client.sessionId) ?? seat.sentRevision;
    this.dropRevision.delete(client.sessionId);
    seat.sentRevision = from;
    this.catchUp(seat);
  }

  override onLeave(client: Client): void {
    const seat = this.seats.get(client.sessionId);
    if (seat && seat.client !== client && seat.connected) return; // superseded by a reconnect
    this.seats.delete(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.physics?.removeCharacter(client.sessionId);
    if (seat) {
      if (![...this.seats.values()].some((s) => s.userId === seat.userId)) {
        for (const r of this.reservations.releaseAll(seat.userId)) this.state.reservations.delete(r.reservationId);
        this.triggers.remove(seat.userId);
        this.gameplay.onPlayerRemoved(seat.userId);
      } else {
        if (seat.active) this.promoteSeat(seat);
        if (!this.primarySeat(seat.userId)) this.gameplay.setConnected(seat.userId, false);
      }
    }
  }

  override onBeforeShutdown(): void {
    void this.shutdown("server shutting down");
  }

  /** Notify, flush queued commits, then close everyone with a reconnect hint (4001). */
  async shutdown(reason: string): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.broadcast("server.notice", { code: "shuttingDown", message: reason.slice(0, 280), reconnectAfterMs: 2_000 });
    await this.host?.service.drain().catch(() => undefined);
    await this.disconnect(ROOM_CLOSE.shutdown).catch(() => undefined);
  }

  override async onDispose(): Promise<void> {
    this.rt.rooms.delete(this.roomId);
    for (const u of this.unsubscribe.splice(0)) u();
    const host = this.host;
    this.host = null;
    if (host) await this.rt.services.registry.release(host).catch((err: unknown) => this.rt.logger.warn("branch release failed", { err }));
    this.gameplay?.dispose();
    this.physics?.dispose();
  }

  override onUncaughtException(error: Error, method: string): void {
    this.rt.logger.error("room error", { method, err: error, roomId: this.roomId });
  }

  // ------------------------------------------------------------------------------- simulation

  private tick(dt: number): void {
    const t0 = performance.now();
    const now = Date.now();
    const nowSec = now / 1000;
    const world = this.world;
    // Gameplay movers / unridden NPCs first, so the physics step re-poses their colliders.
    this.gameplay.beforePhysics();
    this.physics.step();
    const lead = this.rt.config.maxInputLeadSec;
    for (const seat of this.seats.values()) {
      if (!seat.connected) continue;
      if (!seat.active) {
        seat.queue = []; // passive tab (another tab controls this user's player)
        continue;
      }
      seat.budget = Math.min(seat.budget + dt, lead + dt);
      const ruleFly = canFly(world.rules, flightGrantFor(world.rules, seat.userId));
      const primary = this.primarySeat(seat.userId) === seat;
      const ctx = { canFly: ruleFly, excludeIds: [] as string[] };
      const step = (c: CharacterState, input: MoveInput, stepDt: number): CharacterState =>
        primary ? this.gameplay.stepPlayer(seat.userId, c, input, stepDt, ruleFly) : stepCharacter(this.physics, c, input, stepDt, ctx);
      let processed = 0;
      while (seat.queue.length > 0 && processed < 8) {
        const inp = seat.queue[0] as InputMsg;
        if (inp.dt > seat.budget + 1e-6) break;
        seat.queue.shift();
        const v = seat.validator.accept(inp, nowSec);
        if (!v.ok) {
          seat.rejectedInputs += 1;
          continue;
        }
        seat.budget -= inp.dt;
        seat.char = step(seat.char, v.input, inp.dt);
        seat.lastInputAt = now;
        seat.lastInput = v.input;
        processed += 1;
      }
      // An input still queued is only waiting for budget: never spend that budget on gap steps.
      if (processed === 0 && seat.queue.length === 0 && now - seat.lastInputAt > INPUT_GAP_MS && seat.budget >= dt) {
        // No input: keep simulating (gravity, platforms, sliding, mounts) so idle players settle.
        seat.char = step(seat.char, this.gapInput(seat, now - seat.lastInputAt), dt);
        seat.budget -= dt;
      } else if (processed === 0 && primary) {
        // Server-side overrides (teleport, respawn, seat) still apply between inputs.
        const o = this.gameplay.takeOverride(seat.userId);
        if (o) seat.char = o;
      }
      if (seat.char.position[1] < this.physics.killPlaneY) seat.char = respawnCharacter(this.physics, seat.char);
      this.physics.setCharacter(seat.sessionId, seat.char);
    }
    // Triggers: gameplay subjects are users (one primary seat each) whose role may play.
    const subjects = [...this.seats.values()]
      .filter((s) => s.connected && can(s.role, "play") && this.primarySeat(s.userId) === s)
      .map((s) => ({ id: s.userId, position: s.char.position, shape: { kind: "capsule" as const, radius: DEFAULT_CHARACTER_PARAMS.radius, halfHeight: DEFAULT_CHARACTER_PARAMS.halfHeight } }));
    for (const ev of this.triggers.update(this.physics, subjects)) this.gameplay.onTrigger(ev);
    this.gameplay.tick(dt, world);
    // Characters relocated by the physics world during gameplay (e.g. ice thawed under them).
    for (const seat of this.seats.values()) {
      const reg = this.physics.getCharacter(seat.sessionId) as CharacterState | undefined;
      if (reg && reg !== seat.char && reg.teleports > seat.char.teleports) seat.char = reg;
    }
    for (const r of this.reservations.expire(now)) {
      this.state.reservations.delete(r.reservationId);
      this.sendToUser(r.holder, "reserve.state", { reservationId: r.reservationId, status: "expired", holder: r.holder });
    }
    for (const seat of this.seats.values()) {
      const p = this.state.players.get(seat.sessionId);
      if (p) this.writePlayer(p, seat);
    }
    this.state.tick = (this.state.tick + 1) >>> 0;
    this.tickCount += 1;
    this.tickTimes.push(performance.now() - t0);
    if (this.tickTimes.length > 300) this.tickTimes.shift();
  }

  /**
   * Input simulated for a tick with no client input (gap > {@link INPUT_GAP_MS}). Flight controls
   * (`flyUp` / `flyDown` / `flyVertical` / `flyHover`) always keep their LAST values: a gap must
   * never take off, stop a landing or end a hover. Riders and flyers also hold their last move /
   * sprint / jump for {@link INPUT_HOLD_MS} (a slow client's dragon keeps landing / steering
   * instead of being levelled off by a neutral input), then decay linearly to neutral over
   * {@link INPUT_DECAY_MS}. Walkers get the neutral move after the gap (they stop quickly).
   */
  private gapInput(seat: Seat, gapMs: number): MoveInput {
    const last = seat.lastInput;
    if (!last) return { ...NEUTRAL, yawDeg: seat.char.yaw };
    const flight: Pick<MoveInput, "flyUp" | "flyDown" | "flyVertical" | "flyHover"> = {
      flyUp: last.flyUp,
      flyDown: last.flyDown,
      ...(last.flyVertical !== undefined ? { flyVertical: last.flyVertical } : {}),
      ...(last.flyHover !== undefined ? { flyHover: last.flyHover } : {}),
    };
    const holding = seat.char.mountId !== null || seat.char.flying;
    const k = !holding ? 0 : gapMs <= INPUT_HOLD_MS ? 1 : Math.max(0, 1 - (gapMs - INPUT_HOLD_MS) / INPUT_DECAY_MS);
    if (k <= 0) return { ...NEUTRAL, ...flight, yawDeg: seat.char.yaw };
    return { move: [last.move[0] * k, last.move[1] * k], yawDeg: last.yawDeg, jump: last.jump, sprint: last.sprint, ...flight };
  }

  private writePlayer(p: InstanceType<typeof PlayerState>, seat: Seat): void {
    const c = seat.char;
    p.x = c.position[0];
    p.y = c.position[1];
    p.z = c.position[2];
    p.vx = c.velocity[0];
    p.vy = c.velocity[1];
    p.vz = c.velocity[2];
    p.yaw = c.yaw;
    p.flags =
      (c.grounded ? PLAYER_FLAGS.grounded : 0) |
      (c.flying ? PLAYER_FLAGS.flying : 0) |
      (c.swimming ? PLAYER_FLAGS.swimming : 0) |
      (c.wading ? PLAYER_FLAGS.wading : 0) |
      (c.sliding ? PLAYER_FLAGS.sliding : 0) |
      (c.mountId ? PLAYER_FLAGS.mounted : 0) |
      (this.gameplay.canFly(seat.userId, canFly(this.world.rules, flightGrantFor(this.world.rules, seat.userId))) ? PLAYER_FLAGS.canFly : 0);
    p.team = this.gameplay.teamOf(seat.userId);
    p.surface = c.surface;
    p.mountId = c.mountId ?? "";
    p.teleports = c.teleports & 0xffff;
    p.lastSeq = Math.max(0, seat.validator.lastProcessedSeq);
    p.role = seat.role;
  }

  private writeRevision(): void {
    const head = this.host ? this.host.service.head : { revision: this.releaseSnapshot?.revision ?? 0, revisionId: this.releaseSnapshot?.revisionId ?? null, manifestHash: this.releaseSnapshot?.manifestHash ?? null };
    this.state.revision = head.revision;
    this.state.revisionId = head.revisionId ?? "";
    this.state.manifestHash = head.manifestHash ?? "";
  }

  private writeEnvironment(w: WorldState): void {
    const e = this.state.environment ?? new EnvironmentSummary();
    // Effective environment: authored values with the round's gameplay overlay (snow, ice) on top.
    const eff = this.physics.effectiveEnvironment;
    e.timeOfDay = w.environment.timeOfDay;
    e.weather = eff.weather.kind;
    e.weatherIntensity = eff.weather.intensity;
    e.waterLevel = w.environment.waterLevel;
    e.lakeFrozen = this.physics.isFrozen;
    e.flightAllowed = w.rules.flightAllowed;
    // The mode of the rules the round actually uses (authored rules may hold a queued change).
    e.mode = (this.gameplay as GameplayHost | undefined)?.roundRules().rules.mode ?? w.rules.mode;
    if (!this.state.environment) this.state.environment = e;
  }

  /** The user's active seat while connected: the one that plays (gameplay is keyed by user). */
  private primarySeat(userId: string): Seat | null {
    for (const s of this.seats.values()) if (s.userId === userId && s.active && s.connected && !s.kicked) return s;
    return null;
  }

  /** `round.hostLock` payload: lock state, its holder (the world owner while locked), source, last change. */
  private hostLockMessage(): { locked: boolean; holderId: string | null; source: "rules" | "session"; changedAt: number; open: boolean } {
    const l = this.gameplay.hostLock();
    let holder = this.ownerId;
    if (!holder) for (const s of this.seats.values()) if (s.role === "owner" && !s.kicked) holder = s.userId;
    return { locked: l.locked, holderId: l.locked ? holder : null, source: l.source, changedAt: Math.round(this.hostLockAt), open: this.opts.target === "release" };
  }

  private writeRound(r: RoundView): void {
    if (!this.state.round) this.state.round = new RoundSummary();
    const round = this.state.round;
    round.roundId = r.roundId;
    round.phase = r.phase;
    round.stage = r.stage;
    round.mode = r.mode;
    round.remainingMs = r.remainingMs;
    round.startsAt = r.startsAt;
    round.winner = r.winner;
    round.hostLocked = r.hostLocked;
    round.queuedChanges = Math.min(255, r.queuedChanges);
    const keep = new Set(r.scores.map((s) => s.id));
    for (const k of [...round.scores.keys()]) if (!keep.has(k)) round.scores.delete(k);
    for (const v of r.scores) {
      const cur = round.scores.get(v.id) ?? new ScoreState();
      cur.id = v.id;
      cur.kind = v.kind;
      cur.score = v.score;
      cur.rank = v.rank;
      cur.lap = v.lap;
      cur.checkpoint = v.checkpoint;
      cur.finishedMs = v.finishedMs;
      if (!round.scores.has(v.id)) round.scores.set(v.id, cur);
    }
  }

  private writeDynamic(list: readonly DynamicObject[]): void {
    const seen = new Set<string>();
    for (const o of list) {
      seen.add(o.id);
      const d = this.state.dynamic.get(o.id) ?? new DynamicObjectState();
      d.id = o.id;
      d.kind = o.kind;
      d.x = o.position[0];
      d.y = o.position[1];
      d.z = o.position[2];
      d.qx = o.rotation[0];
      d.qy = o.rotation[1];
      d.qz = o.rotation[2];
      d.qw = o.rotation[3];
      d.vx = o.velocity[0];
      d.vy = o.velocity[1];
      d.vz = o.velocity[2];
      d.anim = o.anim;
      d.riderId = o.riderId ? (this.primarySeat(o.riderId)?.sessionId ?? "") : "";
      d.riderUserId = o.riderId ?? "";
      d.flags = o.flags & 0xff;
      d.teleports = o.teleports & 0xffff;
      d.prefab = o.prefab;
      d.pitch = o.pitch ?? 0;
      d.roll = o.roll ?? 0;
      d.speed = o.speed ?? 0;
      if (!this.state.dynamic.has(o.id)) this.state.dynamic.set(o.id, d);
    }
    for (const k of [...this.state.dynamic.keys()]) if (!seen.has(k)) this.state.dynamic.delete(k);
  }

  /** Durable summary of a finished round (audit trail; never per frame). Best effort. */
  private async recordRound(r: RoundRecord): Promise<void> {
    await this.rt.db
      .query(`INSERT INTO audit_log (actor_user_id, action, world_id, target_type, target_id, details) VALUES (NULL, 'round.finished', $1, 'round', $2, $3)`, [
        this.opts.worldId,
        r.roundId,
        JSON.stringify({ mode: r.mode, reason: r.reason, winner: r.winner, durationMs: r.durationMs, target: this.opts.target, results: r.results.slice(0, 64) }),
      ])
      .catch((err: unknown) => this.rt.logger.warn("round summary not recorded", { err, roomId: this.roomId }));
  }

  /** Tick statistics (mean / p95 / max of the simulation callback). */
  tickStats(): TickStats {
    const xs = [...this.tickTimes].sort((a, b) => a - b);
    const mean = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
    return {
      hz: this.rt.config.tickHz,
      patchRateMs: this.rt.config.patchRateMs,
      ticks: this.tickCount,
      meanMs: round3(mean),
      p95Ms: round3(xs.length ? (xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] as number) : 0),
      maxMs: round3(xs.length ? (xs[xs.length - 1] as number) : 0),
      players: this.seats.size,
      connected: [...this.seats.values()].filter((s) => s.connected).length,
    };
  }

  info(): RoomInfo {
    return {
      roomId: this.roomId,
      roomKey: this.opts.roomKey,
      worldId: this.opts.worldId,
      branchId: this.opts.branchId,
      target: this.opts.target === "draft" ? { kind: "draft" } : { kind: "release", releaseId: this.opts.releaseId as string },
      players: [...this.seats.values()].map((s) => ({ userId: s.userId, name: s.claims.displayName, role: s.role, connected: s.connected })),
      tick: this.tickStats(),
    };
  }

  avatars(): Array<{ userId: string; position: [number, number, number] }> {
    return [...this.seats.values()].filter((s) => s.active && !s.kicked).map((s) => ({ userId: s.userId, position: [s.char.position[0], s.char.position[1], s.char.position[2]] }));
  }

  relocateUser(userId: string, position: readonly number[]): boolean {
    const seat = this.activeSeatOf(userId);
    return seat ? this.placeCharacter(seat.sessionId, position) : false;
  }

  reconnectOwner(token: string): string | null {
    for (const s of this.seats.values()) if (!s.connected && !s.kicked && s.client.reconnectionToken === token) return s.userId;
    return null;
  }

  /** Test seam: drop a client's socket without a close handshake (simulated network loss). */
  severConnection(sessionId: string): boolean {
    const c = this.seats.get(sessionId)?.client as unknown as { ref?: { terminate?: () => void } } | undefined;
    if (!c?.ref?.terminate) return false;
    c.ref.terminate();
    return true;
  }

  /** Character state of a session (tests / diagnostics). */
  characterOf(sessionId: string): CharacterState | undefined {
    return this.seats.get(sessionId)?.char;
  }

  // ------------------------------------------------------------------------------- authored state

  private onBranchEvent(e: BranchEvent): void {
    switch (e.type) {
      case "committed":
        this.onCommitted(e.result);
        break;
      case "leaseLost":
        void this.onLeaseLost(e.reason);
        break;
      case "jobProgress":
        this.sendToUser(e.creatorId, "job.progress", e.progress);
        break;
      case "jobSummary":
        if (e.summary) {
          const j = this.state.jobs.get(e.jobId) ?? new JobSummaryState();
          j.jobId = e.summary.jobId;
          j.creatorId = e.summary.creatorId;
          j.status = e.summary.status;
          j.progress = e.summary.progress;
          j.label = e.summary.label.slice(0, 80);
          if (!this.state.jobs.has(e.jobId)) this.state.jobs.set(e.jobId, j);
        } else this.state.jobs.delete(e.jobId);
        break;
      case "closing":
        break;
    }
  }

  private onCommitted(result: StoredCommitResult): void {
    const w = this.world;
    this.writeRevision();
    this.writeEnvironment(w);
    // Honours pending/kinematic entities, lakeFrozen and the gameplay overlay (suppressed / runtime).
    const sync = this.physics.syncFromWorldState(w);
    // Characters pushed out of new geometry / relocated after a thaw: adopt the physics result.
    for (const id of new Set(sync.relocated)) {
      const seat = this.seats.get(id);
      const c = this.physics.getCharacter(id) as CharacterState | undefined;
      if (seat && c) seat.char = c;
    }
    // Gameplay decides: apply now (safe edit) or queue until the next round (unsafe rule change).
    this.gameplay.worldChanged(w);
    this.writeEnvironment(w);
    for (const seat of this.seats.values()) if (seat.connected) this.deliver(seat, result);
  }

  /** Rebuild colliders after an async resource (collision mesh) arrived; adopt any relocations. */
  private resyncPhysics(): void {
    if (this.closing || !this.physics) return;
    const sync = this.physics.syncFromWorldState(this.world);
    this.physics.flush();
    for (const id of new Set(sync.relocated)) {
      const seat = this.seats.get(id);
      const c = this.physics.getCharacter(id) as CharacterState | undefined;
      if (seat && c) seat.char = c;
    }
  }

  /** Test seams: gameplay host, collision-mesh loader, and placing a character (spawn / teleport). */
  get gameplayHost(): GameplayHost {
    return this.gameplay;
  }
  get physicsWorld(): PhysicsWorld {
    return this.physics;
  }
  async settle(): Promise<void> {
    await this.meshes.idle();
    await (this.gameplay as SdkGameplay).idle?.();
  }
  placeCharacter(sessionId: string, position: readonly number[], yawDeg?: number): boolean {
    const seat = this.seats.get(sessionId);
    if (!seat) return false;
    seat.char = teleportCharacter(seat.char, [position[0] as number, position[1] as number, position[2] as number], yawDeg);
    seat.queue = [];
    seat.lastInput = null;
    this.physics.setCharacter(seat.sessionId, seat.char);
    return true;
  }

  /** Send one committed operation to a client, keeping its stream gap-free and in order. */
  private deliver(seat: Seat, r: StoredCommitResult): void {
    if (r.revision <= seat.sentRevision) return;
    if (r.revision > seat.sentRevision + 1) {
      this.catchUp(seat);
      return;
    }
    const drop = this.dropNextDeliveries.get(seat.sessionId) ?? 0;
    if (drop > 0) {
      this.dropNextDeliveries.set(seat.sessionId, drop - 1);
      seat.sentRevision = r.revision; // the server believes it was sent
      return;
    }
    seat.client.send("edit.committed", { operation: r.operation, manifestHash: r.manifestHash, revisionId: r.revisionId });
    seat.sentRevision = r.revision;
  }

  /** Bring a client from `sentRevision` to the head: ordered deltas when in memory, else a snapshot. */
  private catchUp(seat: Seat): void {
    if (!this.host) {
      if (seat.sentRevision < (this.releaseSnapshot?.revision ?? 0)) this.sendSnapshot(seat);
      return;
    }
    const ops = seat.sentRevision >= 0 ? this.host.service.operationsSince(seat.sentRevision) : null;
    if (!ops) {
      this.sendSnapshot(seat);
      return;
    }
    for (const op of ops) {
      seat.client.send("edit.committed", { operation: op.operation, manifestHash: op.manifestHash, revisionId: op.revisionId });
      seat.sentRevision = op.revision;
    }
  }

  private async onLeaseLost(reason: string): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.rt.logger.warn("writer lease lost; closing room", { roomId: this.roomId, reason });
    this.broadcast("server.notice", { code: "leaseLost", message: "This world moved to another server. Reconnecting...", reconnectAfterMs: 1_000 });
    for (const s of this.seats.values()) s.kicked = true;
    const host = this.host;
    this.host = null;
    if (host) await this.rt.services.registry.release(host).catch(() => undefined);
    await this.disconnect(ROOM_CLOSE.leaseLost).catch(() => undefined);
  }

  private onBusEvent(e: WorldBusEvent): void {
    if (e.type === "worldDeleted") {
      if (e.worldId !== this.opts.worldId) return;
      for (const s of [...this.seats.values()]) this.kick(s, "removed", "This world was deleted.", ROOM_CLOSE.removed);
      return;
    }
    if (e.type === "sessionsRevoked") {
      for (const s of [...this.seats.values()]) {
        if (s.userId !== e.userId) continue;
        const hit = e.sessionIds === "all" ? s.claims.sid !== e.exceptSessionId : e.sessionIds.includes(s.claims.sid);
        if (hit) this.kick(s, "kicked", "You were signed out.", ROOM_CLOSE.removed);
      }
      return;
    }
    if (e.type === "profile") return this.onProfile(e.profile);
    if (e.type === "agentFocus") {
      // Private: only the job creator's own connections in a draft room of that world/branch.
      if (e.worldId !== this.opts.worldId || this.opts.target !== "draft" || (e.branchId !== undefined && e.branchId !== this.opts.branchId)) return;
      this.sendToUser(e.creatorId, "agent.focus", e.focus);
      return;
    }
    if (e.worldId !== this.opts.worldId) return;
    if (this.opts.target === "release") {
      // Release access follows visibility, not membership; only removal from a private world matters.
      return;
    }
    // Ownership moved (transfer): the host lock's holder follows the owner.
    const prevOwner = this.ownerId;
    if (e.role === "owner") this.ownerId = e.userId;
    else if (this.ownerId === e.userId) this.ownerId = null;
    if (this.ownerId !== prevOwner && this.gameplay.hostLock().locked) this.broadcast("round.hostLock", this.hostLockMessage());
    for (const s of [...this.seats.values()]) {
      if (s.userId !== e.userId) continue;
      if (e.role === null) {
        this.kick(s, "removed", "You were removed from this world.", ROOM_CLOSE.removed);
        continue;
      }
      if (s.role === e.role) continue;
      s.role = e.role;
      this.gameplay.setRole(s.userId, e.role);
      const p = this.state.players.get(s.sessionId);
      if (p) p.role = e.role;
      if (s.connected) s.client.send("role.update", { role: e.role });
      if (!can(e.role, "edit")) {
        s.conflicts.clear();
        for (const r of this.reservations.releaseAll(s.userId)) this.state.reservations.delete(r.reservationId);
      }
    }
  }

  /** Live profile change: update the synced player entries and tell everyone in the room. */
  private onProfile(p: PlayerProfileUpdate): void {
    let present = false;
    for (const s of this.seats.values()) {
      if (s.userId !== p.userId) continue;
      present = true;
      // Later seats / reconnects / conflict reports use the fresh values too.
      s.claims = { ...s.claims, displayName: p.displayName, avatarColour: p.avatarColour, avatar: p.avatar };
      const st = this.state.players.get(s.sessionId);
      if (st) {
        st.name = p.displayName;
        st.colour = p.avatarColour;
        st.body = p.avatar.body;
        st.hat = p.avatar.hat;
        st.face = p.avatar.face;
      }
    }
    if (this.people.has(p.userId) || present) this.people.set(p.userId, { displayName: p.displayName, colour: p.avatarColour });
    if (present) this.broadcast("player.profile", p);
  }

  private kick(seat: Seat, code: "removed" | "kicked", message: string, closeCode: number): void {
    seat.kicked = true;
    if (seat.connected) {
      seat.client.send("server.notice", { code, message });
      seat.client.leave(closeCode, message);
    } else {
      this.onLeave(seat.client);
    }
  }

  // ------------------------------------------------------------------------------- messages

  private strike(seat: Seat, why: string): void {
    const now = Date.now();
    const win = this.rt.config.strikeWindowMs;
    seat.strikes = seat.strikes.filter((t) => now - t < win);
    seat.strikes.push(now);
    if (seat.strikes.length >= this.rt.config.strikeLimit && !seat.kicked) {
      this.rt.logger.warn("kicking client for protocol abuse", { roomId: this.roomId, userId: seat.userId, why });
      this.kick(seat, "kicked", "Too many invalid or excessive messages.", ROOM_CLOSE.abuse);
    }
  }

  private onAnyMessage(client: Client, type: string, message: unknown): void {
    const seat = this.seats.get(client.sessionId);
    if (!seat || seat.kicked) return;
    const limit = (CLIENT_RATE_LIMITS as Record<string, { tokensPerSec: number; burst: number } | undefined>)[type];
    if (!limit) {
      this.strike(seat, "unknownType");
      return;
    }
    let bucket = seat.buckets.get(type);
    if (!bucket) {
      bucket = new Bucket(limit.tokensPerSec, limit.burst);
      seat.buckets.set(type, bucket);
    }
    if (!bucket.take()) {
      // Movement frames arrive in bursts whenever the socket or this event loop stalls (a tunnel
      // hiccup, a long synchronous job): an honest 30 Hz client then delivers seconds of backlog at
      // once. Excess frames are dropped (prediction reconciles), never counted as abuse.
      if (type === "player.input") {
        seat.rejectedInputs += 1;
        return;
      }
      this.strike(seat, `rateLimited:${type}`);
      if (type === "edit.propose" || type === "edit.undo" || type === "edit.redo") {
        const opId = (message as { operationId?: unknown } | null)?.operationId;
        if (typeof opId === "string" && opId.length <= 64) client.send("edit.rejected", { operationId: opId, errors: [], code: "rateLimited", message: "Slow down: too many edits." });
      } else if (seat.connected) client.send("server.notice", { code: "rateLimited", message: `Too many ${type} messages.` });
      return;
    }
    const parsed = parseClientMessage(type, message);
    if (!parsed.ok) {
      this.strike(seat, parsed.error);
      if (type === "edit.propose") {
        const opId = (message as { operationId?: unknown } | null)?.operationId;
        if (typeof opId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(opId)) {
          client.send("edit.rejected", {
            operationId: opId,
            errors: parsed.error === "invalid" ? parsed.issues.slice(0, 20).map((i) => ({ code: "schema" as const, message: i.message.slice(0, 200), path: i.path.slice(0, 10).map((x) => (typeof x === "number" ? x : String(x))) })) : [],
            code: "invalid",
            message: parsed.error === "tooLarge" ? "Proposal is too large." : "Proposal is malformed.",
          });
        }
      }
      return;
    }
    this.handle(seat, type as ClientMessageType, parsed.payload);
  }

  private handle(seat: Seat, type: ClientMessageType, payload: unknown): void {
    switch (type) {
      case "player.input": {
        const inp = payload as InputMsg;
        if (seat.queue.length >= this.rt.config.maxQueuedInputs) {
          seat.rejectedInputs += 1;
          return;
        }
        seat.queue.push(inp);
        return;
      }
      case "player.interact":
        return this.onInteract(seat, payload as { targetId: string; action: string; seq: number });
      case "presence.point":
        this.broadcast("presence.point", { ...(payload as object), userId: seat.userId }, { except: seat.client });
        return;
      case "edit.propose":
        void this.onPropose(seat, payload as Proposal);
        return;
      case "edit.resolve":
        void this.onResolve(seat, payload as { operationId: string; choice: ResolutionChoice; retargetId?: string; newOperationId?: string });
        return;
      case "edit.undo":
      case "edit.redo":
        void this.onUndoRedo(seat, type === "edit.undo" ? "undo" : "redo", (payload as { operationId: string }).operationId);
        return;
      case "chat.team":
        this.broadcast("chat.team", { from: seat.userId, teamId: "all", text: (payload as { text: string }).text, at: Date.now() });
        return;
      case "reserve.acquire":
        return this.onReserve(seat, payload as { reservationId: string; purpose: Reservation["purpose"]; target: Parameters<ReservationBook["acquire"]>[1]["target"]; ttlMs: number });
      case "reserve.renew": {
        const p = payload as { reservationId: string; ttlMs: number };
        const r = this.reservations.renew(seat.userId, p.reservationId, p.ttlMs, Date.now());
        if (r) {
          const st = this.state.reservations.get(r.reservationId);
          if (st) st.expiresAt = r.expiresAt;
        }
        seat.client.send("reserve.state", r ? { reservationId: p.reservationId, status: "renewed", holder: seat.userId, expiresAt: r.expiresAt } : { reservationId: p.reservationId, status: "expired", holder: seat.userId });
        return;
      }
      case "reserve.release": {
        const p = payload as { reservationId: string };
        const r = this.reservations.release(seat.userId, p.reservationId);
        if (r) this.state.reservations.delete(r.reservationId);
        seat.client.send("reserve.state", { reservationId: p.reservationId, status: "released", holder: seat.userId });
        return;
      }
      case "round.start":
      case "round.end":
      case "round.return": {
        // Permission (role, host lock, rule-allowed starters) is decided by the game session.
        const r =
          type === "round.start"
            ? this.gameplay.startRound(seat.userId, payload as { countdownSec?: number; restart?: boolean })
            : type === "round.end"
              ? this.gameplay.endRound(seat.userId)
              : this.gameplay.returnToBuild(seat.userId);
        if (!r.ok) seat.client.send("server.notice", { code: "refused", message: (r.reason ?? "Round request refused.").slice(0, 280) });
        return;
      }
      case "world.resync": {
        const known = (payload as { knownRevision: number | null }).knownRevision;
        this.onResync(seat, known);
        return;
      }
    }
  }

  private onInteract(seat: Seat, msg: { targetId: string; action: string; seq: number }): void {
    // Only the user's playing seat interacts; reach / cooldown / ownership are validated by gameplay
    // (targets may be authored entities or round-scoped runtime objects such as replacement chests).
    if (this.primarySeat(seat.userId) !== seat) {
      // A second tab / stale connection of the same user: its E press is ignored, so say so.
      this.rt.logger.info("interact refused", { userId: seat.userId, targetId: msg.targetId, reason: "notPrimarySeat", roomId: this.roomId });
      seat.client.send("server.notice", { code: "refused", message: "You're playing in another tab or window." });
      return;
    }
    // Observe-only roles (spectators) never claim pickups / chests / mounts (role checked NOW).
    if (!can(seat.role, "play")) {
      seat.client.send("server.notice", { code: "refused", message: "Spectators can watch but not interact." });
      return;
    }
    const c = seat.char.position;
    const eye: [number, number, number] = [c[0], c[1] + DEFAULT_CHARACTER_PARAMS.halfHeight * 2 + DEFAULT_CHARACTER_PARAMS.radius, c[2]];
    this.gameplay.interact(seat.userId, msg.targetId, eye);
  }

  private onResync(seat: Seat, known: number | null): void {
    if (!this.host || known === null || known < 0) {
      this.sendSnapshot(seat);
      return;
    }
    const svc = this.host.service;
    const head = svc.head.revision;
    if (known >= head) {
      seat.client.send("world.resync", { mode: "operations", fromRevision: head, toRevision: head, operations: [] });
      seat.sentRevision = head;
      return;
    }
    const ops = svc.operationsSince(known);
    if (!ops || ops.length > 500) {
      this.sendSnapshot(seat);
      return;
    }
    seat.client.send("world.resync", { mode: "operations", fromRevision: known, toRevision: head, operations: ops.map((o) => o.operation) });
    seat.sentRevision = head;
  }

  private onReserve(seat: Seat, p: { reservationId: string; purpose: Reservation["purpose"]; target: Parameters<ReservationBook["acquire"]>[1]["target"]; ttlMs: number }): void {
    if (!this.host || !can(seat.role, "edit")) {
      seat.client.send("reserve.state", { reservationId: p.reservationId, status: "denied", holder: seat.userId });
      return;
    }
    const r = this.reservations.acquire(seat.userId, p, Date.now());
    if (!r.ok) {
      seat.client.send("reserve.state", { reservationId: p.reservationId, status: "denied", holder: seat.userId, ...(r.conflictWith ? { conflictWith: r.conflictWith.reservationId } : {}) });
      return;
    }
    const res = r.reservation;
    const st = this.state.reservations.get(res.reservationId) ?? new ReservationState();
    st.reservationId = res.reservationId;
    st.holder = res.holder;
    st.purpose = res.purpose;
    st.ids.clear();
    for (const id of res.ids) st.ids.push(id);
    st.region.clear();
    if (res.region) for (const v of [...res.region.min, ...res.region.max]) st.region.push(v);
    st.expiresAt = res.expiresAt;
    if (!this.state.reservations.has(res.reservationId)) this.state.reservations.set(res.reservationId, st);
    seat.client.send("reserve.state", { reservationId: res.reservationId, status: "granted", holder: seat.userId, expiresAt: res.expiresAt });
  }

  // ------------------------------------------------------------------------------- edits

  private reject(seat: Seat, operationId: string, code: "forbidden" | "reserved" | "rateLimited" | "leaseLost" | "unavailable" | "nothingToUndo" | "nothingToRedo" | "unknownOperation" | "invalid", message: string, extra: object = {}): void {
    seat.client.send("edit.rejected", { operationId, errors: [], code, message, ...extra });
  }

  /** Gate shared by every edit path: draft room, edit permission (checked NOW), live lease. */
  private gate(seat: Seat, operationId: string): BranchHost | null {
    if (!this.host || this.opts.target !== "draft") {
      this.reject(seat, operationId, "forbidden", "Published games cannot be edited.");
      return null;
    }
    if (!can(seat.role, "edit")) {
      this.reject(seat, operationId, "forbidden", "Your role cannot edit this world.");
      return null;
    }
    if (this.host.dead || !this.host.lease.valid) {
      this.reject(seat, operationId, "leaseLost", "This world is moving to another server.");
      return null;
    }
    return this.host;
  }

  private checkReservations(seat: Seat, operationId: string, changes: readonly Change[]): boolean {
    const w = this.world;
    const blocking = this.reservations.blocking(seat.userId, changes, Date.now(), (id) => (getEntity(w, id) ? worldTransform(w, id).position : null));
    if (!blocking) return true;
    const who = this.people.get(blocking.holder)?.displayName ?? "Someone";
    this.reject(seat, operationId, "reserved", `${who} is editing that right now.`, { reservedBy: { userId: blocking.holder, reservationId: blocking.reservationId, expiresAt: blocking.expiresAt } });
    return false;
  }

  private async onPropose(seat: Seat, client: Proposal): Promise<void> {
    const host = this.gate(seat, client.operationId);
    if (!host) return;
    // Clients never act on behalf of a job; identity is attached here from the verified ticket.
    const { jobId: _ignored, ...rest } = client;
    const proposal: Proposal = rest;
    if (!this.checkReservations(seat, proposal.operationId, proposal.changes)) return;
    await this.commitFor(seat, host, proposal);
  }

  private async commitFor(seat: Seat, host: BranchHost, proposal: Proposal): Promise<void> {
    const attributed: AttributedProposal = { ...proposal, actor: { userId: seat.userId, role: seat.role, via: "manual" } };
    let results: OpResult[];
    try {
      results = await host.commit([attributed]);
    } catch (err) {
      this.rt.logger.error("commit threw", { err });
      this.reject(seat, proposal.operationId, "unavailable", "The edit could not be saved. Try again.");
      return;
    }
    const r = results[0];
    if (!r) return;
    switch (r.status) {
      case "committed":
        seat.conflicts.delete(proposal.operationId);
        return; // broadcast to everyone (in order) by the branch event
      case "duplicate":
        if (seat.connected) seat.client.send("edit.committed", { operation: r.operation, manifestHash: r.manifestHash, revisionId: r.revisionId });
        return;
      case "invalid":
        seat.client.send("edit.rejected", { operationId: r.operationId, errors: r.errors.slice(0, 50), code: "invalid", message: "The edit is not valid for this world." });
        return;
      case "rateLimited":
        this.reject(seat, r.operationId, "rateLimited", `Slow down: retry in ${r.retryAfterMs} ms.`);
        return;
      case "fenced":
        this.reject(seat, r.operationId, "leaseLost", "This world is moving to another server.");
        return;
      case "failed":
        this.reject(seat, r.operationId, "unavailable", "The edit could not be saved. Try again.");
        return;
      case "conflict":
        await this.sendConflict(seat, proposal, r.report);
        return;
    }
  }

  private async sendConflict(seat: Seat, proposal: Proposal, report: ConflictReport): Promise<void> {
    const all = [...report.changes, ...report.reads];
    const hasDeleted = all.some((a) => a.class === "conflict:deleted");
    const hasValue = all.some((a) => a.class === "conflict:value");
    const canRetarget = all.some((a) => a.class === "conflict:deleted" && a.retargetCandidates.length > 0);
    const choices: ResolutionChoice[] = hasDeleted ? [...(canRetarget ? (["retarget"] as const) : []), "cancel"] : hasValue ? ["keepMine", "keepTheirs", "cancel"] : ["keepMine", "cancel"];
    const ids = new Set<string>([seat.userId]);
    for (const a of all) {
      if (a.class === "conflict:value") {
        if (a.currentAuthor) ids.add(a.currentAuthor.userId);
        if (a.proposedBy) ids.add(a.proposedBy.userId);
      } else if (a.class === "rebasable") for (const s of a.interveningAuthors) ids.add(s.userId);
    }
    const people = await this.peopleFor([...ids]);
    seat.conflicts.set(proposal.operationId, { proposal, report, at: Date.now() });
    if (seat.conflicts.size > 32) seat.conflicts.delete(seat.conflicts.keys().next().value as string);
    if (seat.connected) seat.client.send("edit.conflict", { operationId: proposal.operationId, report, choices, people });
  }

  private async peopleFor(ids: string[]): Promise<Record<string, ConflictPerson>> {
    const missing = ids.filter((id) => !this.people.has(id));
    if (missing.length > 0) {
      const r = await this.rt.db
        .query<{ id: string; displayName: string; colour: string }>(`SELECT id, display_name AS "displayName", avatar_colour AS colour FROM users WHERE id = ANY($1)`, [missing])
        .catch(() => ({ rows: [] as { id: string; displayName: string; colour: string }[] }));
      for (const row of r.rows) this.people.set(row.id, { displayName: row.displayName, colour: row.colour });
    }
    const out: Record<string, ConflictPerson> = {};
    for (const id of ids) {
      const p = this.people.get(id);
      if (p) out[id] = p;
    }
    return out;
  }

  private async onResolve(seat: Seat, msg: { operationId: string; choice: ResolutionChoice; retargetId?: string; newOperationId?: string }): Promise<void> {
    const pending = seat.conflicts.get(msg.operationId);
    if (!pending) {
      this.reject(seat, msg.operationId, "unknownOperation", "That conflict is no longer pending.");
      return;
    }
    if (msg.choice === "keepTheirs" || msg.choice === "cancel") {
      seat.conflicts.delete(msg.operationId);
      return;
    }
    const host = this.gate(seat, msg.operationId);
    if (!host) return;
    const deletedIds = new Set<string>();
    for (const a of [...pending.report.changes, ...pending.report.reads]) if (a.class === "conflict:deleted") deletedIds.add(a.id);
    let changes: Change[] = pending.proposal.changes.map(stripBefore);
    if (msg.choice === "retarget") {
      const to = msg.retargetId;
      if (!to || !getEntity(this.world, to)) {
        this.reject(seat, msg.operationId, "invalid", "Pick an existing object to retarget to.");
        return;
      }
      changes = changes.map((c) => retarget(c, deletedIds, to));
    }
    seat.conflicts.delete(msg.operationId);
    const proposal: Proposal = {
      ...pending.proposal,
      operationId: msg.newOperationId ?? createId("operation"),
      baseRevision: host.service.head.revision,
      reads: [],
      changes,
    };
    if (!this.checkReservations(seat, proposal.operationId, proposal.changes)) return;
    await this.commitFor(seat, host, proposal);
  }

  private async onUndoRedo(seat: Seat, kind: "undo" | "redo", operationId: string): Promise<void> {
    const host = this.gate(seat, operationId);
    if (!host) return;
    const svc = host.service;
    await svc.drain(); // plan against the latest committed state
    const plan = (kind === "undo" ? planUndo : planRedo)(svc.undoStacks, seat.userId, svc.state, svc.operationLog, operationId);
    if (!plan.ok) {
      if (plan.reason === "operationMissing") this.reject(seat, operationId, "unknownOperation", "That edit is too old to undo here.");
      else this.reject(seat, operationId, plan.reason, kind === "undo" ? "Nothing to undo." : "Nothing to redo.");
      return;
    }
    if (!this.checkReservations(seat, operationId, plan.proposal.changes)) return;
    await this.commitFor(seat, host, plan.proposal);
  }

  private sendToUser(userId: string, type: string, payload: unknown): void {
    for (const s of this.seats.values()) if (s.userId === userId && s.connected) s.client.send(type, payload);
  }
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** Drop the author's `before` values so a forced (keep-mine) re-submission applies over current values. */
function stripBefore(c: Change): Change {
  if ((c.op === "set" || c.op === "env.set" || c.op === "rules.set" || c.op === "move" || c.op === "behaviour.detach") && "before" in c) {
    const { before: _b, ...rest } = c as Change & { before?: unknown };
    return rest as Change;
  }
  return c;
}

/** Point a change that targeted a deleted entity at a replacement. */
function retarget(c: Change, deleted: ReadonlySet<string>, to: string): Change {
  const x = { ...c } as Record<string, unknown>;
  if (typeof x.id === "string" && deleted.has(x.id) && c.op !== "add") x.id = to;
  if (typeof x.parent === "string" && deleted.has(x.parent)) x.parent = to;
  if (c.op === "add" && "entity" in c && c.entity.parent && deleted.has(c.entity.parent)) x.entity = { ...c.entity, parent: to };
  return x as Change;
}

export type { AppliedOperation };
