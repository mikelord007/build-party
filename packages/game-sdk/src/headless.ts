/**
 * Headless host: runs a world's behaviours with simulated players at the fixed tick, exactly like
 * the room does (beforePhysics -> physics.step -> players -> triggers -> session.step), with no
 * network, clock or I/O. Used by tests and the worker's simulate tool.
 */
import { type WorldState } from "@buildparty/protocol";
import {
  type CharacterState,
  createCharacterState,
  DEFAULT_CHARACTER_PARAMS,
  initPhysics,
  INTERACTION_REACH,
  type MoveInput,
  PhysicsWorld,
  type PhysicsWorldOptions,
  TriggerTracker,
  canFly,
} from "@buildparty/simulation";
import { flightGrantFor } from "@buildparty/protocol";
import { BehaviourLibrary } from "./library.js";

// The package builds against the plain ES lib (no DOM/node types); `performance` exists in every runtime we target.
declare const performance: { now(): number };
import { GameSession, type SessionOptions } from "./session.js";
import type { GameEvent } from "@buildparty/protocol";
import type { Role, V3 } from "./host.js";

export const IDLE: MoveInput = { move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false };

export interface HeadlessOptions {
  state: WorldState;
  seed?: number;
  library?: BehaviourLibrary;
  physics?: PhysicsWorldOptions;
  session?: Partial<Omit<SessionOptions, "physics" | "state" | "resolve">>;
  /** Called after the first sync (e.g. to replace terrain with a flat test ground). */
  setup?: (physics: PhysicsWorld) => void;
}

export class HeadlessGame {
  readonly tracker = new TriggerTracker();
  readonly chars = new Map<string, CharacterState>();
  readonly inputs = new Map<string, MoveInput>();
  readonly events: GameEvent[] = [];
  tickTimes: number[] = [];
  private constructor(
    readonly physics: PhysicsWorld,
    readonly session: GameSession,
    readonly library: BehaviourLibrary,
    public state: WorldState,
  ) {}

  static async create(o: HeadlessOptions): Promise<HeadlessGame> {
    await initPhysics();
    const physics = new PhysicsWorld(o.physics ?? {});
    physics.syncFromWorldState(o.state);
    o.setup?.(physics);
    const library = o.library ?? new BehaviourLibrary();
    const session = new GameSession({ physics, state: o.state, resolve: library.resolve, seed: o.seed ?? 1, ...(o.session ?? {}) });
    return new HeadlessGame(physics, session, library, o.state);
  }

  /** Commit-like update: sync physics, then gameplay. */
  setState(state: WorldState): ReturnType<GameSession["setWorld"]> {
    this.state = state;
    const r = this.physics.syncFromWorldState(state);
    for (const id of r.relocated) {
      const c = this.physics.getCharacter(id);
      const mine = this.chars.get(id);
      if (c && mine) this.chars.set(id, { ...mine, position: [c.position[0], c.position[1], c.position[2]], teleports: mine.teleports + 1 });
    }
    return this.session.setWorld(state);
  }

  addPlayer(id: string, o: { role?: Role; position?: V3 } = {}): void {
    const pos = o.position ?? (this.physics.spawnPoint as V3);
    this.session.addPlayer(id, { role: o.role ?? "player", position: pos });
    this.chars.set(id, createCharacterState(pos));
    this.inputs.set(id, IDLE);
  }

  disconnect(id: string): void {
    this.session.setConnected(id, false);
  }

  setInput(id: string, input: Partial<MoveInput>): void {
    this.inputs.set(id, { ...IDLE, ...input });
  }

  /** Interaction with the room's reach validation. */
  interact(id: string, targetId: string): { ok: boolean; reason?: string } {
    const c = this.chars.get(id);
    if (!c) return { ok: false, reason: "missing" };
    const P = DEFAULT_CHARACTER_PARAMS;
    const eye: V3 = [c.position[0], c.position[1] + P.halfHeight * 2 + P.radius, c.position[2]];
    const target = this.session.reachPoint(targetId, eye);
    if (!target) return { ok: false, reason: "missing" };
    const mounted = this.session.player(id)?.mountedOn;
    const ownMount = mounted !== null && mounted !== undefined && this.session.isWithin(targetId, mounted);
    if (!ownMount && !this.physics.canReach(eye, target, INTERACTION_REACH, targetId)) return { ok: false, reason: "outOfReach" };
    return this.session.interact(id, targetId);
  }

  /** One fixed step (same order as the room). */
  step(): void {
    const t0 = performance.now();
    const S = this.session;
    S.beforePhysics();
    this.physics.step();
    const dt = this.physics.timestep;
    for (const [id, c] of [...this.chars].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const p = S.player(id);
      if (!p) continue;
      let next = c;
      if (p.connected) next = S.stepPlayer(id, c, this.inputs.get(id) ?? IDLE, dt, { canFly: canFly(this.state.rules, flightGrantFor(this.state.rules, id)) });
      else {
        const o = S.takeOverride(id);
        if (o) next = o;
      }
      this.chars.set(id, next);
      this.physics.setCharacter(id, next);
    }
    const subjects = [...this.chars]
      .filter(([id]) => S.player(id)?.connected)
      .map(([id, c]) => ({ id, position: c.position, shape: { kind: "capsule" as const, radius: DEFAULT_CHARACTER_PARAMS.radius, halfHeight: DEFAULT_CHARACTER_PARAMS.halfHeight } }));
    for (const ev of this.tracker.update(this.physics, subjects)) S.onTrigger(ev);
    S.step();
    this.events.push(...S.drainEvents());
    this.tickTimes.push(performance.now() - t0);
  }

  run(ticks: number, each?: (i: number) => void): void {
    for (let i = 0; i < ticks; i++) {
      each?.(i);
      this.step();
    }
  }

  /** Step until `pred` holds (max ticks); returns whether it held. */
  until(pred: () => boolean, maxTicks = 600, each?: (i: number) => void): boolean {
    for (let i = 0; i < maxTicks; i++) {
      if (pred()) return true;
      each?.(i);
      this.step();
    }
    return pred();
  }

  char(id: string): CharacterState {
    return this.chars.get(id) as CharacterState;
  }

  /** Walk towards a point (sets input yaw / move). */
  steerTowards(id: string, target: readonly number[], sprint = false): void {
    const c = this.char(id);
    const dx = (target[0] as number) - c.position[0];
    const dz = (target[2] as number) - c.position[2];
    const yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
    this.setInput(id, { move: [0, 1], yawDeg: yaw, sprint });
  }

  stats(): { mean: number; p95: number; max: number } {
    const a = [...this.tickTimes].sort((x, y) => x - y);
    if (!a.length) return { mean: 0, p95: 0, max: 0 };
    return { mean: a.reduce((s, x) => s + x, 0) / a.length, p95: a[Math.floor(a.length * 0.95)] as number, max: a[a.length - 1] as number };
  }
}
