/**
 * Gameplay client for a shared world: everything the room's gameplay host replicates, turned into
 * what the player sees, hears and can do.
 *
 * - Dynamic objects (movers, mounts, vehicles, NPCs) rendered + mirrored into client physics
 *   (`DynamicsMirror`), the ridden mount predicted with the shared `stepMount` (`MountPredictor`).
 * - Interaction: the nearest usable thing in front of you becomes a prompt; E / the touch Use
 *   button sends `player.interact`. Nothing is assumed locally: success shows up as server state
 *   and `game.event` cues, refusals become gentle toasts.
 * - Rounds: stage / scores / timer / queued rule changes read from the room's round summary (late
 *   joiners see the same thing); the rules the running round actually uses from `round.rules`
 *   (the document may hold changes queued for the next round); the host lock from
 *   `round.hostLock`; results from `round.end`; actions are `round.start` / `round.end` /
 *   `round.return` and a `rules.set` proposal for the host lock.
 * - Cues for audio and VFX (`onCue`).
 *
 * One instance per NetSession (`attachGameplay`), disposed with it.
 */
import { type ClientProposal, type GameEvent, type GameRules, type PlayerInput, type WorldState, createId, worldBounds, worldTransform } from "@buildparty/protocol";
import type { CharacterState, MoveInput, PhysicsWorld } from "@buildparty/simulation";
import type { EntityRuntimeState, LocalPlayerPose, RemoteAvatar, Vec3 } from "../engine/sources";
import type { WorldView } from "../engine/worldView";
import { createStore, type Store } from "../lib/store";
import { announce } from "../lib/announcer";
import { toast } from "../ui/primitives";
import type { NetSession } from "../net/session";
import { PLAYER_FLAGS, type NetPlayHooks, type NetPlayerRow } from "../net/netPlayers";
import { slotOfColour } from "../net/look";
import { DynamicsMirror, quatYaw } from "./dynamics";
import { type Interactable, type Prompt, interactablesOf, pickTarget, promptFor } from "./interactables";
import { MountPredictor, defForModel, lookKind, modelOf, presetOf, verbOf, type MountModel } from "./mount";
import type { VehicleVerb } from "@buildparty/simulation";
import { EMPTY_ROUND, type EnvView, type HostLockView, type RoundView, mayControlRound, readDynamic, readEnv, readHostLock, readRound, rowAirborne, rowSpeed, withHostLock } from "./roomView";
import { formatRaceTime, refusalCopy, sortScores } from "./rules";
import { GameAudio } from "../audio/bridge";

export type Cue =
  | { type: "sound"; name: string; position: Vec3 | null; volume: number }
  | { type: "burst"; kind: "coins" | "confetti" | "sparkle" | "checkpoint"; position: Vec3 | null; text?: string }
  | { type: "step"; surface: string; position: Vec3; speed: number }
  | { type: "effect"; effect: string; durationMs: number };

export interface ResultRow {
  id: string;
  name: string;
  slot: number;
  score: number;
  rank: number;
  you: boolean;
  stat: string;
}

export interface RoundResults {
  roundId: string;
  reason: string;
  rows: ResultRow[];
  at: number;
}

export interface RidingInfo {
  id: string;
  model: MountModel;
  kind: "flyer" | "ground" | "vehicle" | "seat";
  name: string;
  /** drive / ride / sail / fly (mount bar wording). */
  verb: VehicleVerb;
  /** Forward speed m/s. */
  speed: number;
  airborne: boolean;
  altitude: number;
}

export interface PromptInfo extends Prompt {
  id: string;
  kind: Interactable["kind"];
}

export interface PlayState {
  round: RoundView;
  env: EnvView | null;
  prompt: PromptInfo | null;
  riding: RidingInfo | null;
  inventory: { item: string; count: number }[];
  /** Personal objective line from the server (quests), "" = none. */
  objective: string;
  results: RoundResults | null;
  /** Wrong-order hint until this epoch ms. */
  hintUntil: number;
  hint: string;
  effects: { effect: string; until: number }[];
  /** Times I passed a checkpoint (drives the highlight pulse). */
  lastCheckpointAt: number;
  /** Server clock estimate: serverNow ≈ Date.now() + clockSkew. */
  clockSkew: number;
  /** Another tab of mine controls my player (server notice "openedElsewhere"); this tab only views. */
  passive: boolean;
  /** Bumped on live profile changes (names / colours) so name-derived UI re-renders. */
  profileRev: number;
  /**
   * Rules in force for the room's round (`round.rules`): `rules` = what the running round uses (in
   * the lobby: what the next round starts with), `queued` = changes waiting for the next round.
   * Null until the server sends it (older servers): use the document's rules then.
   */
  roundRules: { rules: GameRules; queued: GameRules | null; roundId: string | null } | null;
  /** Server host lock (`round.hostLock`); null until sent (older servers: the summary flag only). */
  hostLock: HostLockView | null;
}

const INITIAL: PlayState = { round: EMPTY_ROUND, env: null, prompt: null, riding: null, inventory: [], objective: "", results: null, hintUntil: 0, hint: "", effects: [], lastCheckpointAt: 0, clockSkew: 0, passive: false, profileRev: 0, roundRules: null, hostLock: null };

type MapLike = { forEach(fn: (v: unknown, k: string) => void): void };

const STEP_STRIDE: Record<string, number> = { walk: 0.85, run: 1.2 };

export class GameplayClient {
  readonly state: Store<PlayState> = createStore<PlayState>(INITIAL);
  readonly dynamics: DynamicsMirror;
  private readonly cueListeners = new Set<(c: Cue) => void>();
  private readonly roundListeners = new Set<(e: { type: "start" | "end" | "return" }) => void>();
  private readonly offs: (() => void)[] = [];
  private view: WorldView | null = null;
  private predictor: MountPredictor | null = null;
  private interactables: Interactable[] = [];
  private interactRevision = -1;
  private interactState: WorldState | null = null;
  private target: { it: Interactable; prompt: Prompt } | null = null;
  private interactSeq = 1;
  private lastInteractEdge = false;
  private lastPollMs = 0;
  private lastPromptMs = 0;
  private lastLocalMs = performance.now();
  private lastRoundKey = "";
  private lastEnvKey = "";
  private lastStage = "";
  private roundRequestAt = 0;
  private lastNotice: string | null = null;
  private crops = new Map<string, number>();
  private bridgeRaised = new Map<string, boolean>();
  private stepAcc = 0;
  private wasGrounded = true;
  private airSince = 0;
  private disposed = false;
  private overlayFrozen: boolean | null = null;
  /** Test / accessibility autopilot: walk to a point with real inputs, or hold a fixed input. */
  autopilot: { goal: [number, number] | null; radius: number; hold: Partial<PlayerInput> | null; sprint: boolean; jump?: boolean } = { goal: null, radius: 0.8, hold: null, sprint: false };
  readonly stats = { interactsSent: 0, refusals: 0, events: 0, cues: 0, rounds: 0 };
  /** Touch "Dive / Boost" button held (mount controls on phones). */
  touchSprint = false;
  /** Hover while flying on foot: H held, or the touch Hover toggle. */
  private hoverHeld = false;
  touchHover = false;
  /** Sound for this session (created with the client, disposed with the session). */
  audio: GameAudio | null = null;
  /** Last refusal reasons (diagnostics / tests). */
  readonly refusals: { targetId: string; reason: string; at: number }[] = [];

  constructor(readonly session: NetSession) {
    this.dynamics = new DynamicsMirror({
      world: () => (session.world.ready ? session.world.worldState : null),
      mountKind: (id) => {
        const s = session.world.ready ? session.world.worldState : null;
        return s ? lookKind(modelOf(s, id)) : null;
      },
    });
    session.players.play = this.hooks();
    this.offs.push(session.onRoomMessage((type, payload) => this.onMessage(type, payload)));
    this.offs.push(
      session.status.subscribe(() => {
        const n = session.status.get().notice;
        if (n && n !== this.lastNotice && performance.now() - this.roundRequestAt < 5000) {
          toast(n);
          this.emit({ type: "sound", name: "error", position: null, volume: 0.6 });
        }
        this.lastNotice = n;
      }),
    );
    const timer = setInterval(() => this.poll(), 100);
    this.offs.push(() => clearInterval(timer));
    // Hold H to hover while flying on foot (brakes to a stop and holds position).
    if (typeof window !== "undefined") {
      const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      const down = (e: KeyboardEvent) => {
        if (e.code === "KeyH" && !typing(e.target)) this.hoverHeld = true;
      };
      const up = (e: KeyboardEvent) => {
        if (e.code === "KeyH") this.hoverHeld = false;
      };
      const blur = () => (this.hoverHeld = false);
      window.addEventListener("keydown", down);
      window.addEventListener("keyup", up);
      window.addEventListener("blur", blur);
      this.offs.push(() => {
        window.removeEventListener("keydown", down);
        window.removeEventListener("keyup", up);
        window.removeEventListener("blur", blur);
      });
    }
    this.offs.push(session.onDispose(() => this.dispose()));
  }

  /** Multi-tab "Play here": take control of my player back in this tab (fresh seat). */
  async playHere(): Promise<void> {
    await this.session.conn.takeOver();
  }

  attachView(view: WorldView | null): void {
    this.view = view;
  }

  /** Build mode: E / Use does not mount or use things (the prompt reads "Play to ..."); getting off still works. */
  private buildMode = false;
  setBuildMode(build: boolean): void {
    this.buildMode = build;
  }

  // ------------------------------------------------------------------------------------- events

  onCue(fn: (c: Cue) => void): () => void {
    this.cueListeners.add(fn);
    return () => this.cueListeners.delete(fn);
  }

  onRound(fn: (e: { type: "start" | "end" | "return" }) => void): () => void {
    this.roundListeners.add(fn);
    return () => this.roundListeners.delete(fn);
  }

  emit(c: Cue): void {
    this.stats.cues++;
    for (const l of [...this.cueListeners]) l(c);
  }

  private roundEvent(type: "start" | "end" | "return"): void {
    for (const l of [...this.roundListeners]) l({ type });
  }

  // ------------------------------------------------------------------------------------- identity

  get myUserId(): string {
    return this.session.players.identity().id;
  }

  get mySessionId(): string | null {
    return this.session.conn.sessionId;
  }

  private world(): WorldState | null {
    return this.session.world.ready ? this.session.world.worldState : null;
  }

  nameOf(userId: string): string {
    return userId === this.myUserId ? "You" : this.session.personOf(userId).name;
  }

  slotOf(userId: string): number {
    return userId === this.myUserId ? this.session.players.identity().look.colourSlot : this.session.personOf(userId).slot;
  }

  // ------------------------------------------------------------------------------------- polling

  /** Room state -> stores (10 Hz) and dynamic objects (per frame through the hooks). */
  private poll(): void {
    if (this.disposed) return;
    const room = this.session.conn.room;
    const st = room?.state as unknown;
    if (!st) return;
    const round = withHostLock(readRound(st), this.state.get().hostLock);
    const env = readEnv(st);
    const rk = JSON.stringify(round);
    const ek = JSON.stringify(env);
    if (rk !== this.lastRoundKey || ek !== this.lastEnvKey) {
      this.lastRoundKey = rk;
      this.lastEnvKey = ek;
      this.state.set((s) => ({ ...s, round, env }));
      if (round.stage !== this.lastStage) this.onStage(this.lastStage, round);
      this.applyEnvOverlay(env);
    }
    this.lastStage = round.stage;
    // Multi-tab: once this tab's seat owns a player entry again (after "Play here"), it is active.
    if (this.state.get().passive) {
      const players = (st as { players?: { get?: (k: string) => unknown } }).players;
      const sid = this.mySessionId;
      if (sid && typeof players?.get === "function" && players.get(sid)) this.state.set((x) => ({ ...x, passive: false }));
    }
    // Expire hints / effects.
    const now = Date.now();
    const s = this.state.get();
    if ((s.hint && now > s.hintUntil) || s.effects.some((e) => e.until <= now)) this.state.set((x) => ({ ...x, hint: now > x.hintUntil ? "" : x.hint, effects: x.effects.filter((e) => e.until > now) }));
  }

  private onStage(prev: string, round: RoundView): void {
    if (round.stage === "countdown") {
      this.dynamics.clearCues();
      this.crops.clear();
      this.state.set((s) => ({ ...s, results: null, objective: "" }));
      if (prev !== "") this.roundEvent("start");
    } else if (round.stage === "active" && prev === "countdown") {
      this.emit({ type: "sound", name: "go", position: null, volume: 1 });
    } else if (round.stage === "lobby" && (prev === "results" || prev === "active")) {
      this.dynamics.clearCues();
      this.state.set((s) => ({ ...s, results: null, objective: "" }));
      this.roundEvent("return");
    } else if (round.stage === "results" && !this.state.get().results) {
      // Late joiner (or a missed round.end): rebuild results from the replicated scores.
      this.state.set((s) => ({ ...s, results: this.resultsFrom(round.roundId, "timeUp", round.scores.map((x) => ({ id: x.id, score: x.score, rank: x.rank }))) }));
    }
  }

  private applyEnvOverlay(env: EnvView | null): void {
    const c = this.session.players.physics;
    const s = this.world();
    if (!c || !env || !s) return;
    // The authored document freezes the lake itself (synced from the document); a gameplay freeze
    // (frozen-lake template) only shows up in the room summary: mirror it so ice holds locally too.
    const authored = s.environment.lakeFrozen;
    const want = authored === true || authored === false ? null : env.lakeFrozen;
    if (want === this.overlayFrozen) return;
    this.overlayFrozen = want;
    c.setEnvironmentOverlay(want === null ? null : { lakeFrozen: want });
  }

  private resultsFrom(roundId: string, reason: string, lines: { id: string; score: number; rank: number }[]): RoundResults {
    const me = this.myUserId;
    const round = this.state.get().round;
    const byId = new Map(round.scores.map((x) => [x.id, x] as const));
    const rows = sortScores(lines.map((l) => ({ ...l, finishedMs: byId.get(l.id)?.finishedMs ?? -1 }))).map((l) => {
      const sv = byId.get(l.id);
      const stat = sv && sv.finishedMs >= 0 ? formatRaceTime(sv.finishedMs) : sv && sv.lap > 0 ? `${sv.lap} ${sv.lap === 1 ? "lap" : "laps"}` : "";
      return { id: l.id, name: this.nameOf(l.id), slot: this.slotOf(l.id), score: l.score, rank: l.rank, you: l.id === me, stat };
    });
    return { roundId, reason, rows, at: Date.now() };
  }

  // ------------------------------------------------------------------------------------- messages

  private onMessage(type: string, payload: unknown): void {
    if (this.disposed) return;
    const nowS = performance.now() / 1000;
    switch (type) {
      case "server.notice": {
        const code = (payload as { code?: string }).code;
        if (code === "openedElsewhere") this.state.set((s) => ({ ...s, passive: true, prompt: null }));
        else if (code === "seatActive") this.state.set((s) => ({ ...s, passive: false }));
        return;
      }
      case "player.profile": {
        // The players entry updates in the same patch; rebuild name-derived views.
        this.state.set((s) => ({ ...s, profileRev: s.profileRev + 1, results: s.results ? { ...s.results, rows: s.results.rows.map((r) => ({ ...r, name: this.nameOf(r.id), slot: this.slotOf(r.id) })) } : null }));
        return;
      }
      case "game.event": {
        const m = payload as { events?: GameEvent[] };
        for (const e of m.events ?? []) this.onGameEvent(e, nowS);
        return;
      }
      case "game.visibility": {
        const hidden = (payload as { hidden?: string[] }).hidden ?? [];
        this.dynamics.setVisibility(hidden, nowS);
        return;
      }
      case "game.inventory": {
        const items = (payload as { items?: { item: string; count: number }[] }).items ?? [];
        this.state.set((s) => ({ ...s, inventory: items.filter((i) => i.count > 0) }));
        return;
      }
      case "round.rules": {
        const m = payload as { rules?: GameRules; queued?: GameRules | null; roundId?: string | null };
        if (!m || typeof m.rules !== "object" || m.rules === null) return;
        this.state.set((s) => ({ ...s, roundRules: { rules: m.rules!, queued: m.queued ?? null, roundId: m.roundId ?? null } }));
        return;
      }
      case "round.hostLock": {
        const lock = readHostLock(payload);
        if (!lock) return;
        this.state.set((s) => ({ ...s, hostLock: lock, round: withHostLock(s.round, lock) }));
        // Re-read the summary on the next poll with the new lock applied.
        this.lastRoundKey = "";
        return;
      }
      case "round.start": {
        const m = payload as { roundId: string; startsAt: number };
        this.stats.rounds++;
        this.dynamics.clearCues();
        this.state.set((s) => ({ ...s, results: null, objective: "" }));
        this.roundEvent("start");
        void m;
        return;
      }
      case "round.end": {
        const m = payload as { roundId: string; reason: string; results: { id: string; score: number; rank: number }[] };
        const res = this.resultsFrom(m.roundId, m.reason, m.results ?? []);
        this.state.set((s) => ({ ...s, results: res }));
        const top = res.rows[0];
        if (top?.you) {
          this.emit({ type: "sound", name: "fanfare", position: null, volume: 1 });
          this.emit({ type: "burst", kind: "confetti", position: null });
        } else this.emit({ type: "sound", name: "finish", position: null, volume: 0.8 });
        announce(top ? (top.you ? "Round over. You win." : `Round over. ${top.name} wins.`) : "Round over.");
        this.roundEvent("end");
        return;
      }
      default:
        return;
    }
  }

  private positionOf(id: string): Vec3 | null {
    const p = this.dynamics.shownPose(id);
    if (p) return [p.position[0], p.position[1] + 0.8, p.position[2]];
    const s = this.world();
    const it = this.interactables.find((x) => x.id === id);
    if (it?.bounds) return [(it.bounds.min[0] + it.bounds.max[0]) / 2, it.bounds.max[1], (it.bounds.min[2] + it.bounds.max[2]) / 2];
    const e = s?.entities[id];
    return e ? [...e.transform.position] as Vec3 : null;
  }

  private onGameEvent(e: GameEvent, nowS: number): void {
    this.stats.events++;
    const me = this.myUserId;
    switch (e.type) {
      case "sound":
        this.emit({ type: "sound", name: e.name, position: [...e.position] as Vec3, volume: e.volume });
        return;
      case "anim":
        this.dynamics.cue(e.entityId, e.clip, e.loop, nowS);
        if (e.clip === "bridge-raise" || e.clip === "bridge-lower") this.bridgeRaised.set(e.entityId, e.clip === "bridge-raise");
        if (e.clip === "plant") this.crops.set(e.entityId, 1);
        else if (e.clip === "grow") this.crops.set(e.entityId, (this.crops.get(e.entityId) ?? 1) + 1);
        else if (e.clip === "harvest") this.crops.set(e.entityId, 0);
        return;
      case "toast":
        if (e.userId === null || e.userId === me) toast(e.text);
        return;
      case "objective":
        if (e.userId === null || e.userId === me) this.state.set((s) => ({ ...s, objective: e.text }));
        return;
      case "collected":
        if (e.userId === me) {
          this.emit({ type: "burst", kind: "coins", position: this.positionOf(e.entityId), text: e.amount > 1 ? `+${e.amount}` : undefined });
          this.emit({ type: "sound", name: e.item === "coin" ? "coin" : "pickup", position: null, volume: 0.9 });
        }
        return;
      case "checkpoint":
        if (e.userId === me) {
          this.state.set((s) => ({ ...s, lastCheckpointAt: Date.now(), hint: "", hintUntil: 0 }));
          this.emit({ type: "sound", name: "checkpoint", position: null, volume: 0.9 });
          this.emit({ type: "burst", kind: "checkpoint", position: null, text: `Gate ${e.index}` });
          announce(`Checkpoint ${e.index}${e.lap > 0 ? `, lap ${e.lap + 1}` : ""}`);
        }
        return;
      case "finish":
        if (e.userId === me) {
          this.emit({ type: "sound", name: "finish", position: null, volume: 1 });
          announce(`You finished ${e.rank === 1 ? "first" : `in position ${e.rank}`}.`);
        }
        return;
      case "mount":
        if (e.userId === me) this.emit({ type: "sound", name: "mount", position: null, volume: 0.8 });
        return;
      case "dismount":
        if (e.userId === me) {
          this.emit({ type: "sound", name: "dismount", position: null, volume: 0.7 });
          if (e.reason === "safety") toast("You hopped off somewhere safe.");
          if (e.reason === "round") toast("The round moved you off your ride.");
        }
        return;
      case "score":
        if (e.id === me && e.delta !== 0) this.emit({ type: "burst", kind: "sparkle", position: null, text: `${e.delta > 0 ? "+" : ""}${e.delta}` });
        return;
      case "refused":
        if (e.userId !== me) return;
        this.stats.refusals++;
        this.refusals.push({ targetId: e.targetId, reason: e.reason, at: Date.now() });
        if (this.refusals.length > 20) this.refusals.shift();
        if (e.reason === "cooldown") return;
        if (e.reason === "wrongOrder") {
          const text = refusalCopy("wrongOrder", { nextGate: this.nextGateIndex() });
          this.state.set((s) => ({ ...s, hint: text, hintUntil: Date.now() + 3500 }));
          announce(text);
        } else toast(refusalCopy(e.reason, { riderName: this.riderNameOf(e.targetId) }));
        this.emit({ type: "sound", name: "error", position: null, volume: 0.6 });
        return;
      case "effect":
        if (e.userId === me) {
          const until = Date.now() + (e.durationMs || 4000);
          this.state.set((s) => ({ ...s, effects: [...s.effects.filter((x) => x.effect !== e.effect), { effect: e.effect, until }] }));
          this.emit({ type: "effect", effect: e.effect, durationMs: e.durationMs });
          this.emit({ type: "sound", name: `power-${e.effect}`, position: null, volume: 0.9 });
        }
        return;
      case "phase":
      case "signal":
      default:
        return;
    }
  }

  /** 1-based index of the next race gate for me, or null. */
  nextGateIndex(): number | null {
    return this.nextGate()?.number ?? null;
  }

  /** The gate to head for: the first one after the last I passed (wraps for the next lap). */
  nextGate(): { id: string; index: number; number: number; finish: boolean; position: Vec3 } | null {
    const gates = this.checkpoints();
    if (!gates.length) return null;
    const sc = this.state.get().round.scores.find((x) => x.id === this.myUserId);
    if (sc && sc.finishedMs >= 0) return null;
    const last = sc?.checkpoint ?? -1;
    let k = gates.findIndex((g) => g.index > last);
    if (k < 0) k = 0;
    const g = gates[k]!;
    // Players count gates from the start line: index 1 is "gate 1"; the start / finish line (index 0) comes last.
    return { ...g, number: g.index > 0 ? g.index : g.finish ? gates.length : k + 1 };
  }

  /** Race / course gates in order (behaviour `checkpoint` param `index`, or rules.checkpointOrder). */
  checkpoints(): { id: string; index: number; finish: boolean; position: Vec3 }[] {
    const s = this.world();
    if (!s) return [];
    if (this.gateCache && this.gateCache.state === s) return this.gateCache.list;
    const out: { id: string; index: number; finish: boolean; position: Vec3 }[] = [];
    for (const e of Object.values(s.entities)) {
      const b = e.behaviours.find((x) => x.key === "checkpoint" && x.enabled !== false);
      if (!b) continue;
      const p = (b.params ?? {}) as Record<string, unknown>;
      const order = s.rules.checkpointOrder.indexOf(e.id);
      const index = order >= 0 ? order + 1 : typeof p["index"] === "number" ? (p["index"] as number) : out.length + 1;
      let pos: Vec3 = [...worldTransform(s, e.id).position] as Vec3;
      try {
        const wb = worldBounds(s, e.id);
        pos = [(wb.min[0] + wb.max[0]) / 2, (wb.min[1] + wb.max[1]) / 2, (wb.min[2] + wb.max[2]) / 2];
      } catch {
        /* keep the origin */
      }
      out.push({ id: e.id, index, finish: p["finish"] === true || p["lap"] === true, position: pos });
    }
    out.sort((a, b) => a.index - b.index);
    this.gateCache = { state: s, list: out };
    return out;
  }

  private gateCache: { state: WorldState; list: { id: string; index: number; finish: boolean; position: Vec3 }[] } | null = null;

  private riderNameOf(id: string): string | null {
    const row = this.dynamics.row(id);
    if (!row?.riderUserId) return null;
    return this.nameOf(row.riderUserId);
  }

  // ------------------------------------------------------------------------------------- interaction

  private interactablesFor(s: WorldState): Interactable[] {
    if (s !== this.interactState || s.revision !== this.interactRevision) {
      this.interactables = interactablesOf(s);
      this.interactState = s;
      this.interactRevision = s.revision;
    }
    return this.interactables;
  }

  private bridgeOpen(id: string): boolean {
    const raised = this.bridgeRaised.get(id);
    if (raised !== undefined) return !raised;
    const s = this.world();
    const b = s?.entities[id]?.behaviours.find((x) => x.key === "drawbridge");
    const dyn = this.dynamics.row(id);
    if (dyn && s?.entities[id]) {
      // Late join: compare the live deck rotation with the authored (lowered) one.
      const a = worldTransform(s, id).rotation;
      const q = dyn.rotation;
      const dot = Math.abs(a[0] * q[0] + a[1] * q[1] + a[2] * q[2] + a[3] * q[3]);
      return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI < 30;
    }
    return ((b?.params as Record<string, unknown> | undefined)?.["state"] ?? "open") !== "closed";
  }

  private updatePrompt(pose: { position: Vec3; yawDeg: number }): void {
    const s = this.world();
    const riding = this.state.get().riding;
    let next: PromptInfo | null = null;
    let target: { it: Interactable; prompt: Prompt } | null = null;
    if (s) {
      const list = this.interactablesFor(s);
      if (riding) {
        const it = list.find((x) => x.id === riding.id) ?? { id: riding.id, kind: riding.kind === "vehicle" ? "vehicle" : riding.kind === "seat" ? "ride" : "mount", name: riding.name, verb: "use", flies: riding.kind === "flyer", params: {}, bounds: null };
        const prompt = promptFor(it as Interactable, { riderName: null, bridgeOpen: true, cropStage: 0, ridingThis: true });
        target = { it: it as Interactable, prompt };
      } else if (this.session.role.get() !== "spectator") {
        const nowS = performance.now() / 1000;
        const yaw = this.session.players.lastInput?.yawDeg ?? pose.yawDeg;
        const c = pickTarget(list, pose.position, yaw, (it) => (it.bounds ? this.dynamics.liveBounds(s, it.id, it.bounds) : null), (id) => this.dynamics.isHidden(id, nowS), (it, probe) => this.dynamics.reachDistance(s, it.id, probe));
        if (c) {
          const dyn = this.dynamics.row(c.it.id);
          const riderUser = dyn && dyn.riderUserId && dyn.riderUserId !== this.myUserId ? dyn.riderUserId : null;
          const stage = this.crops.get(c.it.id) ?? (typeof c.it.params["stage"] === "number" ? (c.it.params["stage"] as number) : 0);
          const prompt = promptFor(c.it, { riderName: riderUser ? this.nameOf(riderUser) : null, bridgeOpen: this.bridgeOpen(c.it.id), cropStage: stage, ridingThis: false });
          target = { it: c.it, prompt };
        }
      }
    }
    this.target = target;
    if (target) next = { ...target.prompt, id: target.it.id, kind: target.it.kind };
    const cur = this.state.get().prompt;
    if (JSON.stringify(cur) !== JSON.stringify(next)) this.state.set((x) => ({ ...x, prompt: next }));
  }

  /** E / Use: act on the current prompt. Returns the prompt text, or null when nothing is in reach. */
  interact(): string | null {
    const t = this.target;
    if (!t) return null;
    if (this.state.get().passive) {
      // Another tab of mine controls the player: say so instead of ignoring E.
      toast("You're playing in another tab or window.");
      return null;
    }
    if (this.buildMode && t.prompt.action !== "dismount") {
      toast(`Switch to Play to ${t.prompt.text.charAt(0).toLowerCase()}${t.prompt.text.slice(1)}.`);
      return null;
    }
    if (t.prompt.disabled) {
      toast(t.prompt.text);
      this.emit({ type: "sound", name: "error", position: null, volume: 0.5 });
      return t.prompt.text;
    }
    if (!this.sendInteract(t.it.id, t.prompt.action)) {
      toast("Not connected right now. Try again in a moment.");
      this.emit({ type: "sound", name: "error", position: null, volume: 0.5 });
    }
    return t.prompt.text;
  }

  sendInteract(targetId: string, action: Prompt["action"]): boolean {
    const ok = this.session.conn.send("player.interact", { targetId, action, seq: this.interactSeq++ });
    if (ok) {
      this.stats.interactsSent++;
      this.emit({ type: "sound", name: "select", position: null, volume: 0.4 });
    }
    return ok;
  }

  // ------------------------------------------------------------------------------------- rounds

  private canControl(): boolean {
    const s = this.state.get();
    return mayControlRound(this.session.role.get(), this.myUserId, s.round.hostLocked, s.hostLock?.locked ? s.hostLock.holderId : null, s.hostLock?.open === true);
  }

  /** Who holds the host lock (server `round.hostLock`), null when unlocked or unknown. */
  get hostLockHolder(): string | null {
    const l = this.state.get().hostLock;
    return l?.locked ? l.holderId : null;
  }

  /** The rules the current round runs with (`round.rules`), else the document's rules. */
  activeRules(): GameRules | null {
    return this.state.get().roundRules?.rules ?? this.world()?.rules ?? null;
  }

  get mayControlRound(): boolean {
    return this.canControl();
  }

  startRound(opts: { restart?: boolean; countdownSec?: number } = {}): boolean {
    this.roundRequestAt = performance.now();
    this.emit({ type: "sound", name: "click", position: null, volume: 0.6 });
    return this.session.conn.send("round.start", { countdownSec: opts.countdownSec ?? 3, ...(opts.restart ? { restart: true } : {}) });
  }

  endRound(): boolean {
    this.roundRequestAt = performance.now();
    this.emit({ type: "sound", name: "click", position: null, volume: 0.6 });
    return this.session.conn.send("round.end", { reason: "host" });
  }

  returnToBuild(): boolean {
    this.roundRequestAt = performance.now();
    this.emit({ type: "sound", name: "click", position: null, volume: 0.6 });
    return this.session.conn.send("round.return", {});
  }

  /** Host lock is a rule (`rules.hostLock`, owner only): a normal undoable edit. */
  async setHostLock(on: boolean): Promise<boolean> {
    const s = this.world();
    if (!s) return false;
    const c = this.session.world.context();
    const proposal = { schemaVersion: 1, operationId: createId("operation"), worldId: c.worldId, branchId: c.branchId, baseRevision: c.baseRevision, label: on ? "Lock the round to the host" : "Unlock the round", reads: [], changes: [{ op: "rules.set", field: "hostLock", before: s.rules.hostLock, value: on }] } as unknown as ClientProposal;
    const r = await this.session.world.propose(proposal);
    if (!r.ok) toast(r.message);
    return r.ok;
  }

  // ------------------------------------------------------------------------------------- hooks

  private hooks(): NetPlayHooks {
    return {
      input: (frame) => this.shapeInput(frame),
      beforeStep: (client) => this.beforeStep(client),
      afterInput: (client, seq, frame, dt) => this.afterInput(client, seq, frame, dt),
      local: (pose, st) => this.localPose(pose, st),
      remote: (a, row, nowMs) => this.remotePose(a, row, nowMs),
      entityStates: (nowMs) => this.entityStates(nowMs),
      riding: () => {
        const r = this.state.get().riding;
        return r && r.kind !== "seat" ? { id: r.id, kind: r.kind } : null;
      },
    };
  }

  private pollDynamics(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastPollMs < 4) return;
    this.lastPollMs = now;
    const st = this.session.conn.room?.state as unknown;
    if (!st) return;
    this.dynamics.update(readDynamic(st), now / 1000);
    this.syncRiding();
  }

  /** Track my mount from my seat row; build / drop the predictor. */
  private syncRiding(): void {
    const mine: NetPlayerRow | null = this.state.get().passive ? null : this.session.players.mineRow;
    const mountId = mine?.mountId || "";
    const s = this.world();
    if (!mountId || !s) {
      if (this.predictor) {
        this.predictor = null;
        this.dynamics.ownMount = null;
      }
      if (this.state.get().riding) this.state.set((x) => ({ ...x, riding: null }));
      return;
    }
    const model = modelOf(s, mountId) ?? "horse";
    const def = defForModel(model, presetOf(s, mountId));
    const row = this.dynamics.row(mountId);
    if (def && (!this.predictor || this.predictor.id !== mountId)) {
      const fallback: Vec3 = mine ? [mine.x, mine.y - 1, mine.z] : [0, 0, 0];
      this.predictor = new MountPredictor(mountId, model, def, row, fallback, () => this.excludeFor(mountId));
    }
    const client = this.session.players.physics;
    if (this.predictor && row && client && mine) this.predictor.reconcile(client, row, mine.lastSeq);
    const p = this.predictor;
    const name = s.entities[mountId]?.name ?? "ride";
    const ms = p?.state;
    const info: RidingInfo = {
      id: mountId,
      model,
      // A preset's own movement model wins (a preset boat steers like a vehicle, a plane flies).
      kind: def?.model === "vehicle" ? "vehicle" : def?.model === "flyer" ? "flyer" : (lookKind(model) ?? "ground"),
      name,
      verb: verbOf(s, mountId),
      speed: ms ? Math.round(Math.abs(ms.speed) * 10) / 10 : row ? Math.round(rowSpeed(row) * 10) / 10 : 0,
      airborne: ms ? !ms.grounded : row ? rowAirborne(row) : false,
      altitude: ms ? Math.round(ms.position[1]) : 0,
    };
    const cur = this.state.get().riding;
    if (!cur || cur.id !== info.id || cur.speed !== info.speed || cur.airborne !== info.airborne || cur.altitude !== info.altitude) this.state.set((x) => ({ ...x, riding: info }));
  }

  private excludeCache: { id: string; rev: number; ids: string[] } | null = null;
  private excludeFor(id: string): string[] {
    const s = this.world();
    if (!s) return [id];
    if (this.excludeCache && this.excludeCache.id === id && this.excludeCache.rev === s.revision) return this.excludeCache.ids;
    const ids: string[] = [];
    for (const e of Object.values(s.entities)) {
      let p: string | null = e.id;
      for (let g = 0; p && g < 64; g++) {
        if (p === id) {
          ids.push(e.id);
          break;
        }
        p = s.entities[p]?.parent ?? null;
      }
    }
    this.excludeCache = { id, rev: s.revision, ids };
    return ids;
  }

  private shapeInput(frame: PlayerInput): PlayerInput {
    let f = frame;
    // Autopilot (tests, "go to" helpers): real inputs, same path as keys.
    const ap = this.autopilot;
    if (ap.hold) f = { ...f, ...ap.hold };
    else if (ap.goal) {
      const me = this.session.players.predictedState?.position;
      if (me) {
        const dx = ap.goal[0] - me[0];
        const dz = ap.goal[1] - me[2];
        if (Math.hypot(dx, dz) <= ap.radius) ap.goal = null;
        else f = { ...f, move: [0, 1], yawDeg: (Math.atan2(dx, dz) * 180) / Math.PI, sprint: ap.sprint, ...(ap.jump ? { jump: true } : {}) };
      }
    }
    if (this.touchSprint) f = { ...f, sprint: true };
    // Interaction: the rising edge of E / Use acts on the prompt (the server ignores input.interact).
    const edge = f.interact && !this.lastInteractEdge;
    this.lastInteractEdge = f.interact;
    if (edge) this.interact();
    // Mount controls: Space climbs / jumps, Shift dives on a flyer.
    const r = this.state.get().riding;
    if (r && r.kind === "flyer") {
      const up = f.flyUp || f.jump;
      const down = f.flyDown || f.sprint;
      // The analog axis too (same shared controller on both sides): 1 climb, -1 dive / land, 0 level.
      f = { ...f, flyUp: up, flyDown: down, sprint: false, flyVertical: (up ? 1 : 0) - (down ? 1 : 0), flyHover: this.hoverHeld || this.touchHover };
    }
    // On-foot flight (when granted): analog vertical axis (1 climb, -1 descend, 0 hold altitude) and hover brake.
    else if (!r && this.session.players.predictedState?.flying) {
      const up = f.flyUp || f.jump ? 1 : 0;
      const down = f.flyDown ? 1 : 0;
      f = { ...f, flyVertical: up - down, flyHover: this.hoverHeld || this.touchHover };
    }
    return f;
  }

  private beforeStep(client: PhysicsWorld): void {
    this.pollDynamics();
    if (this.predictor) {
      const p = this.predictor;
      this.dynamics.ownMount = { id: p.id, pose: { position: [...p.state.position] as Vec3, rotation: p.rotation() }, speed: Math.abs(p.state.speed), airborne: !p.state.grounded, vy: p.state.velocity[1] };
    }
    this.dynamics.mirror(client, performance.now() / 1000);
  }

  private afterInput(client: PhysicsWorld, seq: number, frame: PlayerInput, dt: number): void {
    const p = this.predictor;
    if (!p) return;
    const input: MoveInput = {
      move: frame.move,
      yawDeg: frame.yawDeg,
      jump: frame.jump,
      sprint: frame.sprint,
      flyUp: frame.flyUp,
      flyDown: frame.flyDown,
      ...(typeof frame.flyVertical === "number" ? { flyVertical: frame.flyVertical } : {}),
      ...(typeof frame.flyHover === "boolean" ? { flyHover: frame.flyHover } : {}),
    };
    p.step(client, seq, input, dt);
  }

  private localPose(pose: LocalPlayerPose, st: CharacterState | null): LocalPlayerPose {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastLocalMs) / 1000);
    this.lastLocalMs = now;
    this.pollDynamics();
    let out = pose;
    const p = this.predictor;
    if (p) {
      const shown = p.shown(dt);
      const rot = p.rotation();
      this.dynamics.ownMount = { id: p.id, pose: { position: shown, rotation: rot }, speed: Math.abs(p.state.speed), airborne: !p.state.grounded, vy: p.state.velocity[1] };
      const seat = this.dynamics.seatOf(p.id, { position: shown, rotation: quatYaw(p.state.yaw) });
      out = { position: seat, yawDeg: p.state.yaw, velocity: [...p.state.velocity] as Vec3, grounded: true, flying: false, sprinting: false };
    } else if (st?.mountId) {
      // Ride seats (carousel): the server carries us; draw on the seat's live pose.
      const mp = this.dynamics.shownPose(st.mountId);
      if (mp) out = { ...pose, position: this.dynamics.seatOf(st.mountId, mp), grounded: true };
    }
    if (now - this.lastPromptMs > 100) {
      this.lastPromptMs = now;
      this.updatePrompt({ position: st?.position ? ([...st.position] as Vec3) : out.position, yawDeg: out.yawDeg });
    }
    this.localCues(out, st, dt);
    return out;
  }

  /** Footsteps, jump / land from the predicted character (local only). */
  private localCues(pose: LocalPlayerPose, st: CharacterState | null, dt: number): void {
    if (!st || st.mountId) {
      this.wasGrounded = true;
      return;
    }
    const speed = Math.hypot(st.velocity[0], st.velocity[2]);
    if (st.grounded && !st.flying) {
      if (!this.wasGrounded && performance.now() / 1000 - this.airSince > 0.35) this.emit({ type: "sound", name: "land", position: null, volume: 0.7 });
      const stride = speed > 6 ? STEP_STRIDE["run"]! : STEP_STRIDE["walk"]!;
      this.stepAcc += speed * dt;
      if (speed > 0.6 && this.stepAcc >= stride) {
        this.stepAcc = 0;
        const sliding = (this.session.players.mineRow?.flags ?? 0) & PLAYER_FLAGS.sliding;
        const env = this.state.get().env;
        let surface = st.surface === "solid" ? "stone" : st.surface;
        if (sliding || st.surface === "ice") surface = "ice";
        else if ((env?.weather === "snow" || this.world()?.environment.weather.kind === "snow") && surface !== "water") surface = "snow";
        this.emit({ type: "step", surface, position: pose.position, speed });
      }
    } else if (this.wasGrounded && !st.grounded && st.velocity[1] > 2) {
      this.airSince = performance.now() / 1000;
      this.emit({ type: "sound", name: "jump", position: null, volume: 0.6 });
    }
    if (this.wasGrounded && !st.grounded) this.airSince = performance.now() / 1000;
    this.wasGrounded = st.grounded || st.flying;
  }

  private remotePose(a: RemoteAvatar, row: NetPlayerRow, _nowMs: number): RemoteAvatar {
    if (!row.mountId) return a;
    const s = this.world();
    const model = s ? modelOf(s, row.mountId) : null;
    if (model === "seat") {
      const mp = this.dynamics.shownPose(row.mountId);
      return mp ? { ...a, position: a.position, grounded: true } : a;
    }
    const mp = this.dynamics.shownPose(row.mountId);
    if (!mp) return a;
    return { ...a, position: this.dynamics.seatOf(row.mountId, mp), grounded: true, speed: 0 };
  }

  private entityStates(nowMs: number): ReadonlyMap<string, EntityRuntimeState> {
    this.pollDynamics();
    return this.dynamics.entityStates(nowMs);
  }

  // ------------------------------------------------------------------------------------- misc

  /** Rows of the room's players (scoreboard names for people not in the round). */
  roster(): { userId: string; name: string; slot: number; role: string; connected: boolean }[] {
    const players = (this.session.conn.room?.state as { players?: MapLike } | undefined)?.players;
    const out: { userId: string; name: string; slot: number; role: string; connected: boolean }[] = [];
    players?.forEach((p) => {
      const r = p as Record<string, unknown>;
      out.push({ userId: String(r["userId"] ?? ""), name: String(r["name"] ?? "Someone"), slot: slotOfColour(String(r["colour"] ?? "")), role: String(r["role"] ?? ""), connected: r["connected"] !== false });
    });
    return out;
  }

  debug(): Record<string, unknown> {
    const s = this.state.get();
    const p = this.predictor;
    return {
      round: s.round,
      roundRules: s.roundRules ? { mode: s.roundRules.rules.mode, queued: s.roundRules.queued !== null, roundId: s.roundRules.roundId } : null,
      hostLock: s.hostLock,
      env: s.env,
      prompt: s.prompt,
      riding: s.riding,
      inventory: s.inventory,
      objective: s.objective,
      results: s.results,
      hint: s.hint,
      effects: s.effects,
      dynamics: this.dynamics.debug(),
      mount: p ? { id: p.id, model: p.model, position: [...p.state.position], speed: p.state.speed, grounded: p.state.grounded, ...p.stats } : null,
      stats: { ...this.stats },
      refusals: [...this.refusals],
      checkpoints: this.checkpoints().map((c) => ({ id: c.id, index: c.index, finish: c.finish, position: c.position })),
      nextGate: this.nextGate()?.index ?? null,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.session.players.play) this.session.players.play = null;
    for (const o of this.offs.splice(0)) o();
    this.cueListeners.clear();
    this.roundListeners.clear();
    this.dynamics.dispose();
    this.predictor = null;
    this.view = null;
    const dbg = window.__bpDebug as unknown as { play?: unknown } | undefined;
    if (dbg && dbg.play === this) dbg.play = undefined;
  }
}

const clients = new WeakMap<NetSession, GameplayClient>();

/** Create the gameplay client for a shared-world session (call right after constructing it). */
export function attachGameplay(session: NetSession): GameplayClient {
  let c = clients.get(session);
  if (!c) {
    c = new GameplayClient(session);
    clients.set(session, c);
    const audio = new GameAudio(c);
    c.audio = audio;
    session.onDispose(() => audio.dispose());
    const dbg = window.__bpDebug as unknown as { play?: unknown } | undefined;
    if (dbg) dbg.play = c;
  }
  return c;
}

export function gameplayOf(session: NetSession | null): GameplayClient | null {
  return session ? (clients.get(session) ?? null) : null;
}
