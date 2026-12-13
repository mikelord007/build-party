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
  isLakeFrozen,
  isPendingEntity,
  lakeFrozenOverride,
  type Proposal,
  parseClientMessage,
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
  INTERACTION_REACH,
  InputValidator,
  KCC_OFFSET,
  PhysicsWorld,
  respawnCharacter,
  stepCharacter,
  TriggerTracker,
} from "@buildparty/simulation";
import { type Client, Room, ServerError } from "@colyseus/core";
import { verifyRoomTicket, type ServerRoomTicketClaims } from "../auth/room-ticket.js";
import type { OpResult, StoredCommitResult } from "../commit/commit-service.js";
import { LeaseUnavailableError } from "../commit/lease.js";
import type { BranchEvent, BranchHost } from "../commit/registry.js";
import type { RoomInfo, TickStats } from "../services.js";
import { loadWorldState } from "../world/codec.js";
import type { WorldBusEvent } from "./bus.js";
import { type GameplayHost, StubGameplay } from "./gameplay.js";
import { ReservationBook, type Reservation } from "./reservations.js";
import { LEASE_UNAVAILABLE_CODE, type LiveRoom, ROOM_CLOSE, type RoomRuntime, roomRuntime } from "./runtime.js";
import { EnvironmentSummary, JobSummaryState, PLAYER_FLAGS, PlayerState, ReservationState, RoomState, ScoreState } from "./schema.js";

type InputMsg = { seq: number; dt: number; move: [number, number]; yawDeg: number; jump: boolean; sprint: boolean; flyUp: boolean; flyDown: boolean; interact: boolean };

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
  connected: boolean;
  kicked: boolean;
  /** Highest revision whose authored state this client has (snapshot or delivered delta). */
  sentRevision: number;
  buckets: Map<string, Bucket>;
  strikes: number[];
  conflicts: Map<string, PendingConflict>;
  rejectedInputs: number;
}

const NEUTRAL = { move: [0, 0] as [number, number], jump: false, sprint: false, flyUp: false, flyDown: false };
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
  private physics!: PhysicsWorld;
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
    }

    try {
      this.physics = await PhysicsWorld.create({ isGhost: isPendingEntity, timestep: 1 / cfg.tickHz });
      this.physics.syncFromWorldState(state);
      this.physics.setFrozen(lakeFrozenOverride(state.environment));
      this.physics.flush();
    } catch (err) {
      if (this.host) await services.registry.release(this.host).catch(() => undefined);
      this.host = null;
      throw err;
    }

    const s = new RoomState();
    s.worldId = options.worldId;
    s.branchId = options.branchId;
    s.target = options.target;
    s.tick = 0;
    this.state = s;
    this.writeRevision();
    this.writeEnvironment(state);
    this.gameplay = new StubGameplay({
      now: () => Date.now(),
      broadcast: (type, payload) => this.broadcast(type, payload),
      playerIds: () => [...new Set([...this.seats.values()].map((x) => x.userId))],
      setRound: (r) => {
        const round = this.state.round;
        round.roundId = r.roundId;
        round.phase = r.phase;
        round.mode = r.mode;
        round.remainingMs = r.remainingMs;
        for (const k of [...round.scores.keys()]) if (!r.scores.has(k)) round.scores.delete(k);
        for (const [id, v] of r.scores) {
          const cur = round.scores.get(id) ?? new ScoreState();
          cur.id = id;
          cur.kind = v.kind;
          cur.score = v.score;
          if (!round.scores.has(id)) round.scores.set(id, cur);
        }
      },
    });

    if (this.host) this.unsubscribe.push(this.host.subscribe((e) => this.onBranchEvent(e)));
    this.unsubscribe.push(services.bus.subscribe((e) => this.onBusEvent(e)));
    this.onMessage("*", (client: Client, type: string | number, message: unknown) => this.onAnyMessage(client, String(type), message));
    this.setFixedTimestep((ctx) => this.tick(ctx.dt), cfg.tickHz);
    this.rt.rooms.set(this.roomId, this);
  }

  private async loadRelease(o: CreateOptions): Promise<{ state: WorldState; snapshot: Omit<WorldSnapshot, "state"> }> {
    const db = this.rt.db;
    const r = await db.query<{ revisionId: string; worldId: string; diskId: string; manifestHash: string; revision: number }>(
      `SELECT r.revision_id AS "revisionId", r.world_id AS "worldId", w.storage_disk_id AS "diskId", v.manifest_hash AS "manifestHash", r.revision
       FROM releases r JOIN worlds w ON w.id = r.world_id
       JOIN revisions v ON v.world_id = r.world_id AND v.id = r.revision_id
       WHERE r.id = $1 AND r.unpublished_at IS NULL AND w.deleted_at IS NULL`,
      [o.releaseId],
    );
    const row = r.rows[0];
    if (!row) throw new Error("release not found");
    const disk = this.rt.services.storage.open(row.diskId);
    const { manifest, manifestHash } = await disk.readRevision(row.revisionId);
    if (manifestHash !== row.manifestHash) throw new Error("release manifest does not match the database");
    const { state } = await loadWorldState(disk, manifest);
    return {
      state,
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

  override onJoin(client: Client): void {
    const claims = client.auth as ServerRoomTicketClaims;
    const existing = this.seats.get(client.sessionId);
    if (existing) {
      existing.client = client;
      return;
    }
    const spawn = this.spawnSpot();
    const seat: Seat = {
      client,
      sessionId: client.sessionId,
      claims,
      userId: claims.sub,
      role: claims.role,
      char: createCharacterState(spawn, 0),
      validator: new InputValidator({ tickDt: 1 / this.rt.config.tickHz, maxLead: this.rt.config.maxInputLeadSec }),
      queue: [],
      budget: 0,
      lastInputAt: Date.now(),
      connected: true,
      kicked: false,
      sentRevision: -1,
      buckets: new Map(),
      strikes: [],
      conflicts: new Map(),
      rejectedInputs: 0,
    };
    this.seats.set(client.sessionId, seat);
    this.people.set(seat.userId, { displayName: claims.displayName, colour: claims.avatarColour });
    this.physics.setCharacter(client.sessionId, seat.char);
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
    p.connected = true;
    this.writePlayer(p, seat);
    this.state.players.set(client.sessionId, p);
    // Sent just after the join handshake so SDK clients have registered their handlers (messages
    // for unregistered types are dropped client-side). A client can always ask again with
    // `world.resync { knownRevision: null }`.
    this.clock.setTimeout(() => {
      if (seat.sentRevision === -1 && seat.connected && this.seats.get(seat.sessionId) === seat) this.sendSnapshot(seat);
    }, 50);
  }

  private sendSnapshot(seat: Seat): void {
    const snap = this.snapshot();
    seat.client.send("world.snapshot", snap);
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
    const p = this.state.players.get(client.sessionId);
    if (p) p.connected = true;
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
    this.triggers.remove(client.sessionId);
    if (seat) {
      if (![...this.seats.values()].some((s) => s.userId === seat.userId)) {
        for (const r of this.reservations.releaseAll(seat.userId)) this.state.reservations.delete(r.reservationId);
        this.gameplay.onPlayerRemoved(seat.userId);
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
    this.physics.step();
    const lead = this.rt.config.maxInputLeadSec;
    for (const seat of this.seats.values()) {
      if (!seat.connected) continue;
      seat.budget = Math.min(seat.budget + dt, lead + dt);
      const ctx = { canFly: canFly(world.rules, flightGrantFor(world.rules, seat.userId)), excludeIds: [] as string[] };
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
        seat.char = stepCharacter(this.physics, seat.char, v.input, inp.dt, ctx);
        seat.lastInputAt = now;
        processed += 1;
      }
      if (processed === 0 && now - seat.lastInputAt > 150 && seat.budget >= dt) {
        // No input: keep simulating (gravity, platforms, sliding) so idle players settle.
        seat.char = stepCharacter(this.physics, seat.char, { ...NEUTRAL, yawDeg: seat.char.yaw }, dt, ctx);
        seat.budget -= dt;
      }
      if (seat.char.position[1] < this.physics.killPlaneY) seat.char = respawnCharacter(this.physics, seat.char);
      this.physics.setCharacter(seat.sessionId, seat.char);
    }
    // Triggers (characters only: no server-simulated movers yet).
    const subjects = [...this.seats.values()]
      .filter((s) => s.connected)
      .map((s) => ({ id: s.sessionId, position: s.char.position, shape: { kind: "capsule" as const, radius: DEFAULT_CHARACTER_PARAMS.radius, halfHeight: DEFAULT_CHARACTER_PARAMS.halfHeight } }));
    for (const ev of this.triggers.update(this.physics, subjects)) this.gameplay.onTrigger(ev);
    this.gameplay.tick(dt, world);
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
      (c.mountId ? PLAYER_FLAGS.mounted : 0);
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
    e.timeOfDay = w.environment.timeOfDay;
    e.weather = w.environment.weather.kind;
    e.weatherIntensity = w.environment.weather.intensity;
    e.waterLevel = w.environment.waterLevel;
    e.lakeFrozen = isLakeFrozen(w.environment);
    e.flightAllowed = w.rules.flightAllowed;
    e.mode = w.rules.mode;
    if (!this.state.environment) this.state.environment = e;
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
    const sync = this.physics.syncFromWorldState(w);
    const frozen = this.physics.setFrozen(lakeFrozenOverride(w.environment));
    // Characters pushed out of new geometry / relocated after a thaw: adopt the physics result.
    for (const id of new Set([...sync.relocated, ...frozen.relocated])) {
      const seat = this.seats.get(id);
      const c = this.physics.getCharacter(id) as CharacterState | undefined;
      if (seat && c) seat.char = c;
    }
    for (const seat of this.seats.values()) if (seat.connected) this.deliver(seat, result);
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
    if (e.worldId !== this.opts.worldId) return;
    if (this.opts.target === "release") {
      // Release access follows visibility, not membership; only removal from a private world matters.
      return;
    }
    for (const s of [...this.seats.values()]) {
      if (s.userId !== e.userId) continue;
      if (e.role === null) {
        this.kick(s, "removed", "You were removed from this world.", ROOM_CLOSE.removed);
        continue;
      }
      if (s.role === e.role) continue;
      s.role = e.role;
      const p = this.state.players.get(s.sessionId);
      if (p) p.role = e.role;
      if (s.connected) s.client.send("role.update", { role: e.role });
      if (!can(e.role, "edit")) {
        s.conflicts.clear();
        for (const r of this.reservations.releaseAll(s.userId)) this.state.reservations.delete(r.reservationId);
      }
    }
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
      case "round.end": {
        if (!can(seat.role, "startRound")) {
          seat.client.send("server.notice", { code: "kicked", message: "Only builders can start or end rounds." });
          return;
        }
        const r = type === "round.start" ? this.gameplay.startRound(seat.userId, payload as { mode?: never; countdownSec?: number }, this.world) : this.gameplay.endRound(seat.userId);
        if (!r.ok) seat.client.send("server.notice", { code: "resyncRequired", message: (r.reason ?? "Round request refused.").slice(0, 280) });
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
    const w = this.world;
    const e = getEntity(w, msg.targetId);
    if (!e) return;
    const target = worldTransform(w, msg.targetId).position;
    const c = seat.char.position;
    const eye: [number, number, number] = [c[0], c[1] + DEFAULT_CHARACTER_PARAMS.halfHeight * 2 + DEFAULT_CHARACTER_PARAMS.radius, c[2]];
    if (!this.physics.canReach(eye, [target[0], target[1], target[2]], INTERACTION_REACH, msg.targetId)) return;
    this.gameplay.onInteract(seat.userId, msg as never, w);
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
