/**
 * Server gameplay host built on `@buildparty/game-sdk`: one {@link GameSession} per room runs the
 * world's behaviours (built-in hooks + documents loaded by content hash from the world disk,
 * compiled once per process and cached), the round engine, movers, mounts, NPCs and the
 * round-scoped overlay, at the room's fixed tick. Nothing here touches the wall clock inside the
 * simulation; per-frame state is never persisted (only a finished round's summary is recorded).
 */
import { type GameEvent, type GameMode, type Role, type WorldState } from "@buildparty/protocol";
import { BehaviourLibrary, GameSession, type RoundSummaryView } from "@buildparty/game-sdk";
import { type CharacterState, INTERACTION_REACH, type MoveInput, type PhysicsWorld } from "@buildparty/simulation";
import type { GameplayHost, GameplayRoomApi, HostLockView, InteractOutcome, RoundRulesView, RoundView } from "../rooms/gameplay.js";

/** Process-wide behaviour cache: documents are validated + compiled once per content hash. */
let sharedLibrary: BehaviourLibrary | null = null;
export function behaviourLibrary(): BehaviourLibrary {
  sharedLibrary ??= new BehaviourLibrary();
  return sharedLibrary;
}

export interface SdkGameplayOptions {
  state: WorldState;
  physics: PhysicsWorld;
  api: GameplayRoomApi;
  tickHz: number;
  /** Deterministic seed for this room's session (e.g. derived from the room key). */
  seed: number;
  /** Load a stored `behaviour` blob by content hash (null when missing). */
  loadBehaviour: (ref: string) => Promise<Uint8Array | null>;
  library?: BehaviourLibrary;
  onError?: (err: unknown) => void;
  /** Info-level log sink (refused interactions and their reason). */
  log?: (msg: string, fields: Record<string, unknown>) => void;
  /** Rooms of a published game: any player may start / end rounds while the host lock is off. */
  openRounds?: boolean;
}

const MAX_EVENTS_PER_MESSAGE = 256;
const ROUND_PUBLISH_MS = 250;
/** Personal cues go only to their player; everything else is broadcast. */
const PERSONAL: ReadonlySet<GameEvent["type"]> = new Set(["toast", "objective", "refused"]);

export class SdkGameplay implements GameplayHost {
  readonly session: GameSession;
  private readonly lib: BehaviourLibrary;
  private state: WorldState;
  private pendingLoads = 0;
  private lastRoundKey = "";
  private lastRoundPublish = 0;
  private lastDynamicVersion = -1;
  private lastEnvKey = "";
  private lastRulesKey: string;
  /** Identity of the last compared rules objects (skips re-serialising unchanged rules every tick). */
  private lastRulesRef: RoundRulesView;
  private lastLockKey: string;
  private lastDiagVersion = "";
  private readonly visVersions = new Map<string, string>();
  private readonly invVersions = new Map<string, number>();
  private announcedRound: string | null = null;
  private roundStartedAt = 0;
  private disposed = false;

  constructor(private readonly o: SdkGameplayOptions) {
    this.lib = o.library ?? behaviourLibrary();
    this.state = o.state;
    this.session = new GameSession({ physics: o.physics, state: o.state, resolve: this.lib.resolve, seed: o.seed >>> 0, tickHz: o.tickHz, openRounds: o.openRounds ?? false });
    // Initial values are delivered to joiners (sendJoinViews / the room); broadcast changes only.
    this.lastRulesRef = this.roundRules();
    this.lastRulesKey = JSON.stringify(this.lastRulesRef);
    const lock = this.hostLock();
    this.lastLockKey = `${String(lock.locked)}:${lock.source}`;
    void this.preload();
  }

  // ------------------------------------------------------------------------------- world

  worldChanged(state: WorldState): void {
    this.state = state;
    this.session.setWorld(state);
    void this.preload();
  }

  /** Load behaviour documents the current world references but the library does not have yet. */
  private async preload(): Promise<void> {
    const refs = new Set<string>();
    for (const e of Object.values(this.state.entities)) for (const b of e.behaviours) if (!this.lib.has(b.ref)) refs.add(b.ref);
    if (refs.size === 0) return;
    this.pendingLoads++;
    try {
      const loaded = await this.lib.preload(refs, (ref) => this.o.loadBehaviour(ref));
      if (loaded.length > 0 && !this.disposed) this.session.setWorld(this.state);
    } catch (err) {
      this.o.onError?.(err);
    } finally {
      this.pendingLoads--;
    }
  }

  /** Resolves when no behaviour loads are in flight (tests / diagnostics). */
  async idle(): Promise<void> {
    for (let i = 0; i < 200 && this.pendingLoads > 0; i++) await new Promise((r) => setTimeout(r, 5));
  }

  // ------------------------------------------------------------------------------- players

  addPlayer(userId: string, role: Role, position: readonly number[]): void {
    const existed = this.session.player(userId) !== null;
    this.session.addPlayer(userId, { role, position: [position[0] as number, position[1] as number, position[2] as number], connected: true });
    if (existed) this.session.setConnected(userId, true);
    this.visVersions.delete(userId);
    this.invVersions.delete(userId);
  }

  setRole(userId: string, role: Role): void {
    this.session.setRole(userId, role);
  }

  setConnected(userId: string, connected: boolean): void {
    this.session.setConnected(userId, connected);
  }

  onPlayerRemoved(userId: string): void {
    this.session.removePlayer(userId);
    this.visVersions.delete(userId);
    this.invVersions.delete(userId);
  }

  canFly(userId: string, base: boolean): boolean {
    return this.session.canFly(userId, base);
  }

  teamOf(userId: string): string {
    return this.session.round.teamOf(userId) ?? "";
  }

  // ------------------------------------------------------------------------------- simulation

  beforePhysics(): void {
    this.session.beforePhysics();
  }

  stepPlayer(userId: string, char: CharacterState, input: MoveInput, dt: number, canFly: boolean): CharacterState {
    return this.session.stepPlayer(userId, char, input, dt, { canFly });
  }

  takeOverride(userId: string): CharacterState | null {
    return this.session.takeOverride(userId);
  }

  onTrigger(ev: { type: "enter" | "leave"; subjectId: string; triggerId: string }): void {
    this.session.onTrigger(ev);
  }

  tick(): void {
    this.session.step();
    this.publish();
  }

  // ------------------------------------------------------------------------------- requests

  interact(userId: string, targetId: string, eye: readonly number[]): InteractOutcome {
    const S = this.session;
    if (!S.hasEntity(targetId) || !S.player(userId)) {
      // Not silent: the player saw a prompt for something the session cannot act on.
      this.refuse(userId, targetId, "notAllowed", !S.player(userId) ? "noPlayer" : "noEntity");
      return { ok: false, reason: "missing" };
    }
    if (S.isHiddenFor(targetId, userId)) {
      this.refuse(userId, targetId, "alreadyClaimed");
      return { ok: false, reason: "alreadyClaimed" };
    }
    const mounted = S.player(userId)?.mountedOn ?? null;
    const own = mounted !== null && (S.isWithin(targetId, mounted) || S.isWithin(mounted, targetId));
    if (!own && !this.reachable(eye, targetId)) {
      this.refuse(userId, targetId, "outOfReach");
      return { ok: false, reason: "outOfReach" };
    }
    const r = S.interact(userId, targetId);
    if (r.ok) return { ok: true };
    const reason = r.reason === "cooldown" ? "cooldown" : r.reason === "missing" ? "missing" : "notAllowed";
    // No rule reacted (or the role may not act): tell the player instead of failing silently.
    // (The session already emitted its own `refused` cooldown event, so that one is only logged.)
    if (reason === "cooldown") this.o.log?.("interact refused", { userId, targetId, reason });
    else this.refuse(userId, targetId, "notAllowed", r.reason);
    return { ok: false, reason };
  }

  /** Reach to the closest point of the target's live bounds, with no foreign solid in between. */
  private reachable(eye: readonly number[], targetId: string): boolean {
    const from: [number, number, number] = [eye[0] as number, eye[1] as number, eye[2] as number];
    const p = this.session.reachPoint(targetId, from);
    if (!p) return false;
    const d = [p[0] - from[0], p[1] - from[1], p[2] - from[2]] as const;
    const dist = Math.hypot(d[0], d[1], d[2]);
    if (dist > INTERACTION_REACH) return false;
    if (dist < 1e-6) return true;
    const hit = this.o.physics.raycast(from, d, dist);
    if (!hit || hit.distance >= dist - 0.05) return true;
    // Hitting the target itself or another part of the same object counts as reaching it.
    return this.session.isWithin(hit.id, targetId) || this.session.isWithin(targetId, hit.id) || this.sameRoot(hit.id, targetId);
  }

  private sameRoot(a: string, b: string): boolean {
    const root = (id: string): string => {
      let cur = id;
      for (let i = 0; i < 64; i++) {
        const parent = this.state.entities[cur]?.parent ?? null;
        if (!parent) return cur;
        cur = parent;
      }
      return cur;
    };
    return root(a) === root(b);
  }

  private refuse(userId: string, targetId: string, reason: "outOfReach" | "alreadyClaimed" | "notAllowed", detail?: string): void {
    this.o.log?.("interact refused", { userId, targetId, reason, ...(detail && detail !== reason ? { detail } : {}) });
    this.o.api.sendToUser(userId, "game.event", { tick: this.session.tick, events: [{ type: "refused", targetId, reason, userId }] });
  }

  startRound(byUserId: string, req: { mode?: GameMode | undefined; countdownSec?: number | undefined; restart?: boolean | undefined }): { ok: boolean; reason?: string } {
    const r = this.session.startRound(byUserId, { countdownSec: req.countdownSec ?? 3, ...(req.restart ? { restart: true } : {}) });
    if (!r.ok) return { ok: false, reason: r.reason === "locked" ? "The host locked this session: only the owner can start rounds." : r.reason === "notAllowed" ? "Only builders can start rounds." : "A round is already running (send restart to apply queued changes)." };
    this.publish();
    return { ok: true };
  }

  endRound(byUserId: string): { ok: boolean; reason?: string } {
    const r = this.session.endRound(byUserId);
    if (!r.ok) return { ok: false, reason: r.reason === "noRound" ? "No round is running." : "Only builders (or the host, when locked) can end rounds." };
    this.publish();
    return { ok: true };
  }

  returnToBuild(byUserId: string): { ok: boolean; reason?: string } {
    const r = this.session.returnToBuild(byUserId);
    if (!r.ok) return { ok: false, reason: "Only builders (or the host, when locked) can return to build mode." };
    this.publish();
    return { ok: true };
  }

  roundRules(): RoundRulesView {
    const r = this.session.round;
    return { rules: r.rules, queued: r.queuedRules, roundId: r.roundId };
  }

  hostLock(): HostLockView {
    return { locked: this.session.hostLocked, source: this.session.hostLockSource };
  }

  sendJoinViews(userId: string, isBuilder: boolean): void {
    // The rules the running round uses (authored rules may hold changes queued for the next round).
    this.o.api.sendToUser(userId, "round.rules", this.roundRules());
    const vis = this.session.visibilityFor(userId);
    this.o.api.sendToUser(userId, "game.visibility", { hidden: vis.hidden });
    this.visVersions.set(userId, vis.version);
    const inv = this.session.inventoryFor(userId);
    this.o.api.sendToUser(userId, "game.inventory", { items: inv.items });
    this.invVersions.set(userId, inv.version);
    if (isBuilder) this.o.api.sendToUser(userId, "game.diagnostics", { diagnostics: this.session.diagnostics().list });
  }

  dispose(): void {
    this.disposed = true;
  }

  // ------------------------------------------------------------------------------- replication

  private publish(): void {
    const api = this.o.api;
    const S = this.session;
    // Cues.
    const events = S.drainEvents();
    if (events.length) {
      const shared: GameEvent[] = [];
      const personal = new Map<string, GameEvent[]>();
      for (const e of events) {
        const uid = "userId" in e ? e.userId : null;
        if (PERSONAL.has(e.type) && uid) personal.set(uid, [...(personal.get(uid) ?? []), e]);
        else shared.push(e);
        if (e.type === "phase") this.onPhase(e.phase, e.roundId);
      }
      for (let i = 0; i < shared.length; i += MAX_EVENTS_PER_MESSAGE) api.broadcast("game.event", { tick: S.tick, events: shared.slice(i, i + MAX_EVENTS_PER_MESSAGE) });
      for (const [uid, list] of personal) api.sendToUser(uid, "game.event", { tick: S.tick, events: list.slice(0, MAX_EVENTS_PER_MESSAGE) });
    }
    // Round summary (structure on change; remaining time at 4 Hz).
    const view = S.roundSummary();
    const key = JSON.stringify({ ...view, remainingMs: 0 });
    const now = api.now();
    if (key !== this.lastRoundKey || (view.remainingMs >= 0 && now - this.lastRoundPublish >= ROUND_PUBLISH_MS)) {
      this.lastRoundKey = key;
      this.lastRoundPublish = now;
      api.setRound(this.roundView(view));
    }
    // Per-player visibility + inventory.
    for (const p of S.players()) {
      const vis = S.visibilityFor(p.id);
      if (this.visVersions.get(p.id) !== vis.version) {
        this.visVersions.set(p.id, vis.version);
        api.sendToUser(p.id, "game.visibility", { hidden: vis.hidden });
      }
      const inv = S.inventoryFor(p.id);
      if (this.invVersions.get(p.id) !== inv.version) {
        this.invVersions.set(p.id, inv.version);
        api.sendToUser(p.id, "game.inventory", { items: inv.items });
      }
    }
    // Builder diagnostics (not while documents are still loading: avoids transient "not loaded").
    if (this.pendingLoads === 0) {
      const d = S.diagnostics();
      if (d.version !== this.lastDiagVersion) {
        this.lastDiagVersion = d.version;
        api.sendToBuilders("game.diagnostics", { diagnostics: d.list });
      }
    }
    // Dynamic objects.
    if (S.dynamic.currentVersion !== this.lastDynamicVersion) {
      this.lastDynamicVersion = S.dynamic.currentVersion;
      api.setDynamic(S.dynamic.list());
    }
    // Active / queued round rules and the host lock (on change only).
    const rules = this.roundRules();
    const ref = this.lastRulesRef;
    if (ref.rules !== rules.rules || ref.queued !== rules.queued || ref.roundId !== rules.roundId) {
      this.lastRulesRef = rules;
      const rulesKey = JSON.stringify(rules);
      if (rulesKey !== this.lastRulesKey) {
        this.lastRulesKey = rulesKey;
        api.rulesChanged(rules);
      }
    }
    const lock = this.hostLock();
    const lockKey = `${String(lock.locked)}:${lock.source}`;
    if (lockKey !== this.lastLockKey) {
      this.lastLockKey = lockKey;
      api.hostLockChanged(lock);
    }
    // Environment overlay (snow / ice).
    const env = this.o.physics.effectiveEnvironment;
    const envKey = `${env.weather.kind}:${env.weather.intensity}:${String(this.o.physics.isFrozen)}`;
    if (envKey !== this.lastEnvKey) {
      if (this.lastEnvKey !== "") api.environmentChanged();
      this.lastEnvKey = envKey;
    }
  }

  private roundView(v: RoundSummaryView): RoundView {
    const startsAt = v.sdkPhase === "countdown" ? this.o.api.now() + Math.max(0, v.remainingMs) : this.roundStartedAt;
    return {
      roundId: v.roundId,
      phase: v.phase,
      stage: v.sdkPhase,
      mode: v.mode,
      remainingMs: v.remainingMs,
      startsAt,
      winner: v.winner ?? "",
      hostLocked: v.hostLocked,
      queuedChanges: v.queuedChanges,
      scores: v.scores,
    };
  }

  private onPhase(phase: "lobby" | "countdown" | "active" | "results", roundId: string): void {
    const api = this.o.api;
    const S = this.session;
    const rules = S.round.rules;
    if ((phase === "countdown" || phase === "active") && this.announcedRound !== roundId) {
      this.announcedRound = roundId;
      const startsAt = api.now() + (phase === "countdown" ? Math.max(0, S.round.remainingMs(S.tick)) : 0);
      this.roundStartedAt = startsAt;
      const teams = rules.teams.map((t) => ({ teamId: t.id, members: S.players().filter((p) => S.round.teamOf(p.id) === t.id).map((p) => p.id) }));
      api.broadcast("round.start", {
        roundId,
        mode: rules.mode,
        startsAt,
        durationSec: rules.roundDurationSec === null ? null : Math.max(10, Math.min(3600, Math.round(rules.roundDurationSec))),
        teams,
      });
    }
    if (phase === "active") this.roundStartedAt = api.now();
    if (phase === "results") {
      const reason = S.round.endReason === "time" ? "timeUp" : S.round.endReason === "manual" ? "host" : "winCondition";
      const results = [
        ...S.round.results.map((r) => ({ id: r.id, kind: "user" as const, score: Math.round(r.score), rank: Math.max(1, r.rank) })),
        ...[...S.round.teamScores].sort((a, b) => b[1] - a[1]).map(([id, score], i) => ({ id, kind: "team" as const, score: Math.round(score), rank: i + 1 })),
      ];
      api.broadcast("round.end", { roundId, endedAt: api.now(), reason, results });
      api.recordRound({ roundId, mode: rules.mode, reason, winner: S.round.winner, durationMs: Math.max(0, api.now() - this.roundStartedAt), results });
    }
  }
}

/** Stable 32-bit seed from a string (room key). */
export function seedFromString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
