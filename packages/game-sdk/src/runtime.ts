/**
 * Deterministic, budgeted interpreter. Runs compiled rules as resumable threads over the flat
 * instruction lists, on the fixed-step tick only, with a seeded RNG and no wall clock / I/O.
 * Each instance gets an instruction quota per tick; work over quota resumes next tick, and an
 * instance that stays over budget is suspended with a diagnostic instead of stalling the room.
 */
import { canonicalJson, type BehaviourDiagnostic, type GameEvent } from "@buildparty/protocol";
import { createRng, type Rng } from "@buildparty/simulation";
import type { BoundInstance, CompiledRule, Instr } from "./compiler.js";
import { fnv1a, FNV_SEED } from "./hash.js";
import type { GameHost, HostOp, HostResult, V3 } from "./host.js";
import type { RoundEngine } from "./round.js";
import type { Action, Event, EventType, Expr, ItemRef, ParamValue, PlayerSel, Pos, Pred, RoundPhase, Target, VarDecl } from "./schema.js";

export interface RuntimeLimits {
  /** Instructions one instance may execute per tick. */
  instancePerTick: number;
  /** Instructions all instances together may execute per tick. */
  worldPerTick: number;
  /** Consecutive over-budget ticks before an instance is suspended. */
  suspendAfterTicks: number;
  maxThreadsPerInstance: number;
  /** Live spawned entities per instance / in the world. */
  maxSpawnsPerInstance: number;
  maxSpawnsWorld: number;
}

export const DEFAULT_RUNTIME_LIMITS: Readonly<RuntimeLimits> = {
  instancePerTick: 256,
  worldPerTick: 8192,
  suspendAfterTicks: 90,
  maxThreadsPerInstance: 64,
  maxSpawnsPerInstance: 32,
  maxSpawnsWorld: 256,
};

export type Value = number | boolean | string | V3;

/** An event as delivered to rules. */
export interface RtEvent {
  type: EventType;
  /** Subject entity (interacted, entered, checkpoint, mount...). */
  entity: string | null;
  player: string | null;
  /** Name for timer / signal / var / item events. */
  name?: string;
  phase?: RoundPhase;
  values?: Partial<Record<"amount" | "index" | "lap" | "rank" | "value" | "timeMs", number>>;
  /** Only this instance (timers, start). */
  instance?: string;
  /** Only instances attached to these entities (targeted signals). */
  entities?: string[];
}

interface Ctx {
  player: string | null;
  entity: string | null;
  values: NonNullable<RtEvent["values"]>;
}

interface Thread {
  id: number;
  rule: CompiledRule;
  pc: number;
  ctx: Ctx;
  waitUntil: number;
  slots: number[];
  parent: Thread | null;
  pending: number;
  done: boolean;
}

interface Instance {
  key: string;
  self: string;
  bound: BoundInstance;
  threads: Thread[];
  timers: Map<string, { due: number; period: number | null }>;
  every: Map<number, number>;
  proximity: Map<number, Set<string>>;
  cooldowns: Map<string, number>;
  once: Set<string>;
  groups: Map<string, Set<string>>;
  spawned: Set<string>;
  /** Entity ids this instance registered as round checkpoints (unregistered when it is dropped). */
  checkpoints: Set<string>;
  suspended: boolean;
  overBudgetTicks: number;
  threadOverflowReported: boolean;
}

/** Callbacks into the session for round-level actions. */
export interface RuntimeHooks {
  startRound(countdownSec: number): void;
  endRound(): void;
  resetRound(): void;
  /** Player claim policy default and collectible score. */
  checkpointByIndex(index: number): string | null;
  checkpointReached(userId: string, entityId: string): void;
  finish(userId: string): void;
}

export interface LogEntry {
  tick: number;
  kind: string;
  data: unknown;
}

function isV3(v: unknown): v is V3 {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number");
}

export class Runtime {
  readonly limits: RuntimeLimits;
  private instances = new Map<string, Instance>();
  private sorted: Instance[] = [];
  private queue: RtEvent[] = [];
  private nextQueue: RtEvent[] = [];
  private delayed: { tick: number; seq: number; op: HostOp }[] = [];
  private seq = 0;
  private threadSeq = 0;
  private vars = new Map<string, Value>();
  private varDecls = new Map<string, VarDecl>();
  private rng: Rng;
  private hash = FNV_SEED;
  private logRing: LogEntry[] = [];
  private diags: BehaviourDiagnostic[] = [];
  private diagVersion = 0;
  private spawnedWorld = 0;
  /** Instruction count executed in the last tick (stats). */
  lastTickInstructions = 0;

  constructor(
    private readonly host: GameHost,
    private readonly round: RoundEngine,
    private readonly hooks: RuntimeHooks,
    seed: number,
    limits: Partial<RuntimeLimits> = {},
  ) {
    this.limits = { ...DEFAULT_RUNTIME_LIMITS, ...limits };
    this.rng = createRng(seed >>> 0);
  }

  // -------------------------------------------------------------------------------------------
  // Instances
  // -------------------------------------------------------------------------------------------

  instanceKey(b: Pick<BoundInstance, "entityId" | "key">): string {
    return `${b.entityId}#${b.key}`;
  }

  /** Replace the instance set: unchanged ones keep their state; new / changed ones start fresh. */
  setInstances(list: readonly BoundInstance[], opts: { keep?: (key: string) => boolean } = {}): { added: string[]; removed: string[]; changed: string[] } {
    const res = { added: [] as string[], removed: [] as string[], changed: [] as string[] };
    const next = new Map<string, BoundInstance>();
    for (const b of list) next.set(this.instanceKey(b), b);
    for (const [key, inst] of [...this.instances]) {
      const b = next.get(key);
      if (!b) {
        if (opts.keep?.(key)) continue;
        this.dropInstance(inst);
        res.removed.push(key);
      } else if (b.program.hash !== inst.bound.program.hash || canonicalJson(b.params) !== canonicalJson(inst.bound.params)) {
        if (opts.keep?.(key)) continue;
        this.dropInstance(inst);
        this.addInstance(b);
        res.changed.push(key);
      }
    }
    for (const [key, b] of next) {
      if (!this.instances.has(key)) {
        this.addInstance(b);
        res.added.push(key);
      }
    }
    this.sorted = [...this.instances.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return res;
  }

  /** Attach a copy of an instance to another entity (replacement collectibles). */
  cloneInstance(fromKey: string, entityId: string): string | null {
    const src = this.instances.get(fromKey);
    if (!src) return null;
    const b: BoundInstance = { ...src.bound, entityId };
    const key = this.instanceKey(b);
    if (this.instances.has(key)) return key;
    this.addInstance(b);
    this.sorted = [...this.instances.values()].sort((a, c) => (a.key < c.key ? -1 : a.key > c.key ? 1 : 0));
    return key;
  }

  hasInstance(key: string): boolean {
    return this.instances.has(key);
  }
  instanceKeys(): string[] {
    return this.sorted.map((i) => i.key);
  }
  isSuspended(key: string): boolean {
    return this.instances.get(key)?.suspended ?? false;
  }
  bound(key: string): BoundInstance | null {
    return this.instances.get(key)?.bound ?? null;
  }

  private addInstance(b: BoundInstance): void {
    const inst: Instance = {
      key: this.instanceKey(b),
      self: b.entityId,
      bound: b,
      threads: [],
      timers: new Map(),
      every: new Map(),
      proximity: new Map(),
      cooldowns: new Map(),
      once: new Set(),
      groups: new Map(),
      spawned: new Set(),
      checkpoints: new Set(),
      suspended: false,
      overBudgetTicks: 0,
      threadOverflowReported: false,
    };
    for (const v of b.program.vars) {
      const prev = this.varDecls.get(v.name);
      if (prev && (prev.type !== v.type || prev.scope !== v.scope) && v.scope !== "entity")
        this.report(inst, "varType", "warning", `var "${v.name}" is declared ${v.scope}/${v.type} here but ${prev.scope}/${prev.type} elsewhere`, `vars`);
      else if (!prev) this.varDecls.set(v.name, v);
    }
    for (const r of b.program.rules) if (r.on.type === "every") inst.every.set(r.index, this.host.tick + Math.max(1, Math.round(r.on.seconds * this.host.tickHz)));
    this.instances.set(inst.key, inst);
    this.queue.push({ type: "start", entity: b.entityId, player: null, instance: inst.key });
  }

  private dropInstance(inst: Instance): void {
    for (const id of [...inst.spawned].sort()) this.perform(inst, { op: "remove", id });
    this.spawnedWorld -= inst.spawned.size;
    inst.spawned.clear();
    this.instances.delete(inst.key);
    // Checkpoints it registered go with it (a deleted race track's finish line must not stay
    // "the line" for the next course), unless another live instance registered the same entity.
    for (const id of inst.checkpoints) {
      let shared = false;
      for (const other of this.instances.values()) if (other.checkpoints.has(id)) shared = true;
      if (!shared) this.round.unregisterCheckpoint(id);
    }
    inst.checkpoints.clear();
    // Events addressed to the dropped instance (its start, timers) must not reach a new
    // instance that reuses the key.
    this.queue = this.queue.filter((e) => e.instance !== inst.key);
    this.nextQueue = this.nextQueue.filter((e) => e.instance !== inst.key);
  }

  /**
   * Round boundary: discard events raised by the previous round that were not delivered yet
   * (signals, var changes, collected items, interactions, triggers, phase changes...) and
   * delayed host ops (countdown toasts). Without this an event raised on the last tick before a
   * return-to-build / restart is delivered to the fresh instances afterwards (e.g. a chest's
   * "open" signal swings its lid in build mode). Instance `start` and player join / leave events
   * are kept: they describe the present, not the round that ended.
   */
  discardPending(): void {
    const keep = (e: RtEvent) => e.type === "start" || e.type === "playerJoin" || e.type === "playerLeave";
    this.queue = this.queue.filter(keep);
    this.nextQueue = this.nextQueue.filter(keep);
    this.delayed = [];
  }

  /** Despawn everything instances spawned (round reset). */
  clearSpawned(): void {
    for (const inst of this.sorted) {
      for (const id of [...inst.spawned].sort()) this.perform(inst, { op: "remove", id });
      this.spawnedWorld -= inst.spawned.size;
      inst.spawned.clear();
      for (const g of inst.groups.values()) for (const id of [...g]) if (!this.host.hasEntity(id)) g.delete(id);
    }
  }

  /** Reset round-scoped runtime state: round / player / team vars, per-round once flags, threads keep running. */
  resetRoundState(): void {
    for (const [k] of [...this.vars]) {
      const name = k.slice(k.lastIndexOf("\u0000") + 1);
      const d = this.varDecls.get(name);
      if (d && (d.scope === "round" || d.scope === "player" || d.scope === "team")) this.vars.delete(k);
    }
    for (const inst of this.sorted) for (const k of [...inst.once]) if (k.startsWith("R:")) inst.once.delete(k);
  }

  // -------------------------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------------------------

  /** Queue an event for processing at the next {@link tick}. */
  dispatch(ev: RtEvent): void {
    this.queue.push(ev);
  }

  /** Is an event of this type queued for the next {@link tick}? */
  hasPending(type: RtEvent["type"]): boolean {
    return this.queue.some((e) => e.type === type);
  }

  /** Run one fixed step. */
  tick(): void {
    const now = this.host.tick;
    // Delayed host ops (countdown toasts).
    if (this.delayed.length) {
      const due = this.delayed.filter((d) => d.tick <= now).sort((a, b) => a.tick - b.tick || a.seq - b.seq);
      this.delayed = this.delayed.filter((d) => d.tick > now);
      for (const d of due) this.performRaw(d.op);
    }
    // Clocks: timers and `every`.
    for (const inst of this.sorted) {
      if (inst.suspended) continue;
      for (const name of [...inst.timers.keys()].sort()) {
        const t = inst.timers.get(name) as { due: number; period: number | null };
        if (t.due > now) continue;
        if (t.period) t.due = now + t.period;
        else inst.timers.delete(name);
        this.queue.push({ type: "timer", entity: inst.self, player: null, name, instance: inst.key });
      }
      for (const [ri, due] of [...inst.every].sort((a, b) => a[0] - b[0])) {
        if (due > now) continue;
        const r = inst.bound.program.rules[ri] as CompiledRule;
        inst.every.set(ri, now + Math.max(1, Math.round((r.on as Extract<Event, { type: "every" }>).seconds * this.host.tickHz)));
        this.fire(inst, r, { player: null, entity: inst.self, values: {} });
      }
      this.proximity(inst);
    }
    const q = this.queue;
    this.queue = [];
    for (const ev of q) this.deliver(ev);
    this.run();
    // Events raised during this tick (signals, var changes, collected items) are seen next tick.
    this.queue.push(...this.nextQueue);
    this.nextQueue = [];
  }

  private deliver(ev: RtEvent): void {
    for (const inst of this.sorted) {
      if (inst.suspended) continue;
      if (ev.instance !== undefined && ev.instance !== inst.key) continue;
      if (ev.entities !== undefined && !ev.entities.some((e) => this.host.isWithin(inst.self, e) || inst.self === e)) continue;
      for (const r of inst.bound.program.rules) {
        if (r.on.type !== ev.type) continue;
        if (!this.matches(inst, r.on, ev)) continue;
        this.fire(inst, r, { player: ev.player, entity: ev.entity, values: ev.values ?? {} });
      }
    }
  }

  private matches(inst: Instance, on: Event, ev: RtEvent): boolean {
    switch (on.type) {
      case "interact":
      case "triggerEnter":
      case "triggerLeave":
      case "collision":
      case "mounted":
      case "dismounted": {
        if (ev.entity === null) return false;
        const targets = this.targets(inst, on.target ?? "self", { player: ev.player, entity: ev.entity, values: {} });
        return targets.some((t) => t === ev.entity || this.host.isWithin(ev.entity as string, t));
      }
      case "timer":
      case "signal":
      case "varChanged":
        return on.type === "timer" ? on.name === ev.name : on.type === "signal" ? on.name === ev.name : on.var === ev.name;
      case "itemCollected":
        return on.item === undefined || on.item === ev.name;
      case "checkpoint":
        return on.index === undefined || on.index === ev.values?.index;
      case "phase":
        return on.phase === ev.phase;
      default:
        return true;
    }
  }

  private proximity(inst: Instance): void {
    for (const r of inst.bound.program.rules) {
      if (r.on.type !== "proximity") continue;
      const on = r.on;
      const centreId = on.target ? this.targets(inst, on.target, { player: null, entity: null, values: {} })[0] : inst.self;
      const centre = centreId ? this.host.entityPosition(centreId) : null;
      const now = new Set<string>();
      if (centre) {
        if (on.subject === "player") {
          for (const p of this.host.players()) if (p.connected && dist(p.position, centre) <= on.radius) now.add(`p:${p.id}`);
        } else for (const id of this.host.near(centre, on.radius, on.subject.tag)) if (id !== centreId && !this.host.isWithin(id, centreId as string)) now.add(`e:${id}`);
      }
      const prev = inst.proximity.get(r.index) ?? new Set<string>();
      inst.proximity.set(r.index, now);
      const changed = on.edge === "enter" ? [...now].filter((s) => !prev.has(s)) : [...prev].filter((s) => !now.has(s));
      for (const s of changed.sort()) {
        const isP = s.startsWith("p:");
        this.fire(inst, r, { player: isP ? s.slice(2) : null, entity: isP ? centreId ?? null : s.slice(2), values: {} });
      }
    }
  }

  private fire(inst: Instance, r: CompiledRule, ctx: Ctx): void {
    const phase = this.round.phase;
    if (r.when === "round" && phase !== "active") return;
    if (r.when === "build" && (phase === "active" || phase === "countdown")) return;
    const now = this.host.tick;
    let onceKey: string | null = null;
    if (r.once) {
      const p = ctx.player ?? "-";
      onceKey = r.once === "forever" ? `F:${r.index}` : r.once === "perPlayer" ? `F:${r.index}:${p}` : r.once === "perRound" ? `R:${r.index}` : `R:${r.index}:${p}`;
      if (inst.once.has(onceKey)) return;
    }
    if (r.cooldownSec > 0) {
      const k = `rule:${r.index}:${ctx.player ?? "-"}`;
      const until = inst.cooldowns.get(k) ?? -1;
      if (now < until) {
        if (ctx.player && r.on.type === "interact") this.performRaw({ op: "emit", event: { type: "refused", targetId: ctx.entity ?? inst.self, reason: "cooldown", userId: ctx.player } });
        return;
      }
    }
    if (r.cond && !this.pred(inst, r.cond, ctx)) return;
    if (r.cooldownSec > 0) inst.cooldowns.set(`rule:${r.index}:${ctx.player ?? "-"}`, now + Math.round(r.cooldownSec * this.host.tickHz));
    if (onceKey) inst.once.add(onceKey);
    if (inst.threads.length >= this.limits.maxThreadsPerInstance) {
      if (!inst.threadOverflowReported) {
        inst.threadOverflowReported = true;
        this.report(inst, "runtimeThreads", "warning", `more than ${this.limits.maxThreadsPerInstance} concurrent rule runs; extra firings dropped`, `rules[${r.index}]`);
      }
      return;
    }
    inst.threads.push({ id: ++this.threadSeq, rule: r, pc: 0, ctx, waitUntil: now, slots: new Array(r.slots).fill(0), parent: null, pending: 0, done: false });
  }

  // -------------------------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------------------------

  private run(): void {
    const now = this.host.tick;
    let world = this.limits.worldPerTick;
    let total = 0;
    for (const inst of this.sorted) {
      if (inst.suspended || !inst.threads.length) {
        inst.overBudgetTicks = 0;
        continue;
      }
      let quota = Math.min(this.limits.instancePerTick, world);
      let over = false;
      for (let ti = 0; ti < inst.threads.length; ti++) {
        const th = inst.threads[ti] as Thread;
        if (th.done || th.pending > 0 || th.waitUntil > now) continue;
        while (!th.done && th.pending === 0 && th.waitUntil <= now) {
          if (quota <= 0) {
            over = true;
            break;
          }
          quota--;
          total++;
          this.step(inst, th);
        }
        if (over) break;
      }
      world -= Math.min(this.limits.instancePerTick, world) - quota;
      inst.threads = inst.threads.filter((t) => !t.done);
      if (over) {
        inst.overBudgetTicks++;
        if (inst.overBudgetTicks >= this.limits.suspendAfterTicks) {
          inst.suspended = true;
          inst.threads = [];
          this.report(inst, "runtimeBudget", "error", `behaviour exceeded ${this.limits.instancePerTick} instructions per tick for ${inst.overBudgetTicks} ticks and was suspended`, "", "add waits inside long repeats");
        }
      } else inst.overBudgetTicks = 0;
    }
    this.lastTickInstructions = total;
  }

  private finishThread(inst: Instance, th: Thread): void {
    th.done = true;
    if (th.parent) {
      th.parent.pending--;
      if (th.parent.pending <= 0) th.parent.pending = 0;
    }
    void inst;
  }

  private step(inst: Instance, th: Thread): void {
    const code = th.rule.code;
    const ins = code[th.pc] as Instr | undefined;
    if (!ins) {
      this.finishThread(inst, th);
      return;
    }
    const now = this.host.tick;
    switch (ins.op) {
      case "end":
      case "stop":
        if (ins.op === "stop") {
          // `stop` ends the whole rule run, including a forEach / parallel parent.
          let p: Thread | null = th;
          while (p) {
            p.done = true;
            p = p.parent;
          }
          for (const t of inst.threads) {
            let a = t.parent;
            while (a) {
              if (a === th || a.done) t.done = true;
              a = a.parent;
            }
          }
          return;
        }
        this.finishThread(inst, th);
        return;
      case "wait": {
        const s = this.num(inst, ins.s, th.ctx);
        const ticks = Math.max(0, Math.round(clamp(s, 0, 3600) * this.host.tickHz));
        th.pc++;
        if (ticks > 0) th.waitUntil = now + ticks;
        return;
      }
      case "jz":
        th.pc = this.pred(inst, ins.c, th.ctx) ? th.pc + 1 : ins.to;
        return;
      case "jmp":
        th.pc = ins.to;
        return;
      case "rep": {
        const n = Math.floor(clamp(this.num(inst, ins.n, th.ctx), 0, 1000));
        th.slots[ins.slot] = n;
        th.pc = n > 0 ? th.pc + 1 : ins.to;
        return;
      }
      case "loop":
        th.slots[ins.slot] = (th.slots[ins.slot] ?? 0) - 1;
        th.pc = (th.slots[ins.slot] as number) > 0 ? ins.to : th.pc + 1;
        return;
      case "fork": {
        th.pc++;
        for (const start of ins.starts) this.child(inst, th, start, th.ctx);
        return;
      }
      case "each": {
        th.pc++;
        for (const pid of this.players(inst, ins.sel, th.ctx)) this.child(inst, th, ins.start, { ...th.ctx, player: pid });
        return;
      }
      case "cool": {
        const k = `cool:${ins.key}:${ins.per === "player" ? th.ctx.player ?? "-" : "*"}`;
        if (now < (inst.cooldowns.get(k) ?? -1)) {
          this.finishThread(inst, th);
          return;
        }
        inst.cooldowns.set(k, now + Math.round(clamp(this.num(inst, ins.s, th.ctx), 0, 3600) * this.host.tickHz));
        th.pc++;
        return;
      }
      case "act": {
        th.pc++;
        let cont = true;
        try {
          cont = this.exec(inst, ins.a, th.ctx);
        } catch (e) {
          this.report(inst, "runtimeError", "warning", `action failed: ${(e as Error).message}`, ins.path);
        }
        if (!cont) this.finishThread(inst, th);
        return;
      }
    }
  }

  private child(inst: Instance, parent: Thread, start: number, ctx: Ctx): void {
    if (inst.threads.length >= this.limits.maxThreadsPerInstance) {
      if (!inst.threadOverflowReported) {
        inst.threadOverflowReported = true;
        this.report(inst, "runtimeThreads", "warning", `more than ${this.limits.maxThreadsPerInstance} concurrent branches; extra branches dropped`, `rules[${parent.rule.index}]`);
      }
      return;
    }
    parent.pending++;
    inst.threads.push({ id: ++this.threadSeq, rule: parent.rule, pc: start, ctx, waitUntil: this.host.tick, slots: [...parent.slots], parent, pending: 0, done: false });
  }

  // -------------------------------------------------------------------------------------------
  // Values, selectors
  // -------------------------------------------------------------------------------------------

  private param(inst: Instance, name: string): ParamValue | undefined {
    return inst.bound.params[name];
  }

  private targets(inst: Instance, t: Target, ctx: Ctx): string[] {
    const H = this.host;
    if (t === "self") return [inst.self];
    if (t === "event") return ctx.entity ? [ctx.entity] : [];
    if ("id" in t) return H.hasEntity(t.id) ? [t.id] : [];
    if ("tag" in t) return H.tagged(t.tag);
    if ("child" in t) {
      const c = H.childId(inst.self, t.child);
      return c ? [c] : [];
    }
    if ("group" in t) return [...(inst.groups.get(t.group) ?? [])].filter((id) => H.hasEntity(id)).sort();
    if ("nearest" in t) {
      const me = H.entityPosition(inst.self);
      let best: string | null = null;
      let bd = Infinity;
      for (const id of H.tagged(t.nearest)) {
        if (id === inst.self) continue;
        const p = H.entityPosition(id);
        if (!p || !me) continue;
        const d = dist(p, me);
        if (d < bd) {
          bd = d;
          best = id;
        }
      }
      return best ? [best] : [];
    }
    const v = this.param(inst, t.param);
    const d = inst.bound.program.params.find((p) => p.name === t.param);
    if (typeof v !== "string" || v === "") return [];
    if (d?.type === "tag") return H.tagged(v);
    return H.hasEntity(v) ? [v] : [];
  }

  private players(inst: Instance, sel: PlayerSel, ctx: Ctx): string[] {
    const H = this.host;
    const all = H.players();
    if (sel === "event") return ctx.player && H.player(ctx.player) ? [ctx.player] : [];
    if (sel === "all") return all.filter((p) => p.connected).map((p) => p.id);
    if (sel === "rider") return all.filter((p) => p.mountedOn !== null && (p.mountedOn === inst.self || H.isWithin(p.mountedOn, inst.self))).map((p) => p.id);
    if (sel === "leader") {
      const r = this.round.ranking(H.tick);
      const top = r[0];
      return top && top.score > 0 ? r.filter((x) => x.score === top.score).map((x) => x.id) : [];
    }
    if ("team" in sel) return all.filter((p) => p.connected && this.round.teamOf(p.id) === sel.team).map((p) => p.id);
    const me = H.entityPosition(inst.self);
    return me ? all.filter((p) => p.connected && dist(p.position, me) <= sel.within).map((p) => p.id) : [];
  }

  private pos(inst: Instance, p: Pos, ctx: Ctx): V3 | null {
    const H = this.host;
    if (isV3(p)) return [p[0], p[1], p[2]];
    if (p === "self") return H.entityPosition(inst.self);
    if (p === "player") return ctx.player ? (H.player(ctx.player)?.position ?? null) : null;
    if ("param" in p) {
      const v = this.param(inst, p.param);
      if (isV3(v)) return [v[0], v[1], v[2]];
      return typeof v === "string" ? H.entityPosition(v) : null;
    }
    const id = this.targets(inst, p.at, ctx)[0];
    if (!id) return null;
    const base = p.anchor !== undefined ? H.anchorPosition(id, p.anchor) : H.entityPosition(id);
    if (!base) return null;
    const o = p.offset ?? [0, 0, 0];
    return [base[0] + o[0], base[1] + o[1], base[2] + o[2]];
  }

  private varKey(inst: Instance, name: string, of: Target | PlayerSel | undefined, ctx: Ctx): string | null {
    const d = inst.bound.program.vars.find((v) => v.name === name) ?? this.varDecls.get(name);
    if (!d) return null;
    switch (d.scope) {
      case "world":
      case "round":
        return `${d.scope}\u0000${name}`;
      case "entity": {
        const id = of === undefined ? inst.self : this.targets(inst, of as Target, ctx)[0];
        return id ? `e:${id}\u0000${name}` : null;
      }
      case "player": {
        const id = of === undefined ? ctx.player : this.players(inst, of as PlayerSel, ctx)[0];
        return id ? `p:${id}\u0000${name}` : null;
      }
      case "team": {
        let team: string | null = null;
        if (of !== undefined && typeof of === "object" && "team" in of) team = of.team;
        else {
          const pid = of === undefined ? ctx.player : this.players(inst, of as PlayerSel, ctx)[0];
          team = pid ? this.round.teamOf(pid) : null;
        }
        return team ? `t:${team}\u0000${name}` : null;
      }
    }
  }

  private getVar(inst: Instance, name: string, of: Target | PlayerSel | undefined, ctx: Ctx): Value {
    const d = inst.bound.program.vars.find((v) => v.name === name) ?? this.varDecls.get(name);
    const k = this.varKey(inst, name, of, ctx);
    const v = k ? this.vars.get(k) : undefined;
    return v ?? (d?.default as Value) ?? 0;
  }

  /** Public vars for replication: `scope:owner:name` -> value. */
  publicVars(): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of [...this.vars].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const i = k.lastIndexOf("\u0000");
      const name = k.slice(i + 1);
      if (!this.varDecls.get(name)?.public || isV3(v)) continue;
      out[`${k.slice(0, i)}:${name}`] = v;
    }
    return out;
  }

  /** Read a var (tests / HUD). `owner` is the entity / player / team id for scoped vars. */
  readVar(scope: VarDecl["scope"], owner: string | null, name: string): Value | undefined {
    const k = scope === "world" || scope === "round" ? `${scope}\u0000${name}` : `${scope === "entity" ? "e" : scope === "player" ? "p" : "t"}:${owner}\u0000${name}`;
    return this.vars.get(k) ?? (this.varDecls.get(name)?.default as Value | undefined);
  }

  private eval(inst: Instance, e: Expr, ctx: Ctx): Value {
    if (typeof e === "number" || typeof e === "boolean" || typeof e === "string") return e;
    if (isV3(e)) return [e[0], e[1], e[2]];
    if ("param" in e) return (this.param(inst, e.param) as Value | undefined) ?? 0;
    if ("var" in e) return this.getVar(inst, e.var, e.of, ctx);
    if ("op" in e) {
      const a = this.num(inst, e.a, ctx);
      const b = this.num(inst, e.b, ctx);
      switch (e.op) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          return b === 0 ? 0 : a / b;
        case "min":
          return Math.min(a, b);
        case "max":
          return Math.max(a, b);
        case "mod":
          return b === 0 ? 0 : ((a % b) + b) % b;
      }
    }
    if ("random" in e) {
      const a = this.num(inst, e.random[0], ctx);
      const b = this.num(inst, e.random[1], ctx);
      return a + (b - a) * this.rng.float();
    }
    if ("event" in e) return ctx.values[e.event] ?? 0;
    if ("count" in e) {
      const q = e.count;
      if ("players" in q) return this.players(inst, q.players, ctx).length;
      if ("tagged" in q) return this.host.tagged(q.tagged).length;
      if ("group" in q) return this.targets(inst, { group: q.group }, ctx).length;
      if ("item" in q) return ctx.player ? this.host.itemCount(ctx.player, q.item) : 0;
      if (!ctx.player) return 0;
      const tagged = new Set(this.host.tagged(q.claimed));
      return this.round.claimsOf(ctx.player).filter((id) => tagged.has(id)).length + [...tagged].filter((id) => this.round.isClaimed(id, null)).length;
    }
    if ("score" in e) {
      const p = this.players(inst, e.score, ctx)[0];
      return p ? this.round.scoreOf(p) : 0;
    }
    if ("distance" in e) {
      const a = this.pos(inst, e.distance[0], ctx);
      const b = this.pos(inst, e.distance[1], ctx);
      return a && b ? dist(a, b) : 1e9;
    }
    return this.host.tick;
  }

  private num(inst: Instance, e: Expr, ctx: Ctx): number {
    const v = this.eval(inst, e, ctx);
    return typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : 0;
  }

  private pred(inst: Instance, p: Pred, ctx: Ctx): boolean {
    switch (p.type) {
      case "compare": {
        const a = this.eval(inst, p.a, ctx);
        const b = this.eval(inst, p.b, ctx);
        return compare(a, b, p.op);
      }
      case "and":
        return p.all.every((q) => this.pred(inst, q, ctx));
      case "or":
        return p.any.some((q) => this.pred(inst, q, ctx));
      case "not":
        return !this.pred(inst, p.not, ctx);
      case "hasTag":
        return this.targets(inst, p.target, ctx).some((id) => this.host.entityTags(id).includes(p.tag));
      case "distance": {
        const a = this.pos(inst, p.from, ctx);
        const b = this.pos(inst, p.to, ctx);
        return a !== null && b !== null && compare(dist(a, b), this.num(inst, p.value, ctx), p.op);
      }
      case "team":
        return ctx.player !== null && this.round.teamOf(ctx.player) === p.team;
      case "role":
        return ctx.player !== null && this.host.player(ctx.player)?.role === p.role;
      case "phase":
        return p.phase === "build" ? this.round.phase === "lobby" || this.round.phase === "results" : this.round.phase === p.phase;
      case "hasItem":
        return ctx.player !== null && this.host.itemCount(ctx.player, p.item) >= (p.count !== undefined ? this.num(inst, p.count, ctx) : 1);
      case "chance":
        return this.rng.float() < this.num(inst, p.p, ctx);
      case "isMounted":
        return ctx.player !== null && (this.host.player(ctx.player)?.mountedOn ?? null) !== null;
      case "isRider": {
        if (!ctx.player) return false;
        const m = this.host.player(ctx.player)?.mountedOn ?? null;
        if (!m) return false;
        return this.targets(inst, p.target ?? "self", ctx).some((t) => m === t || this.host.isWithin(m, t));
      }
      case "claimed":
        return this.targets(inst, p.target ?? "self", ctx).some((id) => this.round.isClaimed(id, ctx.player));
      case "hidden":
        return this.targets(inst, p.target, ctx).some((id) => this.host.isRemoved(id) || this.host.isHiddenFor(id, ctx.player));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------------------------

  private perform(inst: Instance, op: HostOp): HostResult {
    this.log("op", op);
    return this.host.perform(op);
    void inst;
  }
  private performRaw(op: HostOp): HostResult {
    this.log("op", op);
    return this.host.perform(op);
  }

  private emitEvent(event: GameEvent): void {
    this.performRaw({ op: "emit", event });
  }

  /** Execute one action. Returns false to end the thread (e.g. a refused claim). */
  private exec(inst: Instance, a: Action, ctx: Ctx): boolean {
    const H = this.host;
    const hz = H.tickHz;
    const ticks = (e: Expr) => Math.max(0, Math.round(clamp(this.num(inst, e, ctx), 0, 3600) * hz));
    const each = (sel: PlayerSel, fn: (pid: string) => void) => {
      for (const pid of this.players(inst, sel, ctx)) fn(pid);
    };
    const eachT = (t: Target, fn: (id: string) => void) => {
      for (const id of this.targets(inst, t, ctx)) fn(id);
    };
    switch (a.type) {
      case "spawn": {
        const at = this.pos(inst, a.at, ctx);
        if (!at) return true;
        const n = Math.floor(clamp(a.count !== undefined ? this.num(inst, a.count, ctx) : 1, 0, 64));
        const spread = a.spread !== undefined ? this.num(inst, a.spread, ctx) : 0;
        for (let i = 0; i < n; i++) {
          if (inst.spawned.size >= this.limits.maxSpawnsPerInstance || this.spawnedWorld >= this.limits.maxSpawnsWorld) {
            this.report(inst, "runtimeSpawns", "warning", `spawn budget reached (${this.limits.maxSpawnsPerInstance} per behaviour, ${this.limits.maxSpawnsWorld} per world)`, "");
            break;
          }
          const ang = this.rng.float() * Math.PI * 2;
          const r = spread > 0 ? spread * Math.sqrt(this.rng.float()) : 0;
          const p: V3 = [at[0] + Math.cos(ang) * r, at[1], at[2] + Math.sin(ang) * r];
          const yaw = a.yaw !== undefined ? this.num(inst, a.yaw, ctx) : 0;
          const res = this.perform(inst, { op: "spawn", prefab: a.prefab, position: p, yaw, tags: a.tags ?? [], npc: null, snap: spread > 0 });
          if (res.ok && res.id) this.adopt(inst, res.id, a.group);
        }
        return true;
      }
      case "npcSpawn": {
        const at = this.pos(inst, a.at, ctx);
        if (!at) return true;
        if (inst.spawned.size >= this.limits.maxSpawnsPerInstance || this.spawnedWorld >= this.limits.maxSpawnsWorld) {
          this.report(inst, "runtimeSpawns", "warning", `spawn budget reached`, "");
          return true;
        }
        const res = this.perform(inst, { op: "spawn", prefab: a.prefab, position: at, yaw: 0, tags: ["npc"], npc: { hostile: a.hostile ?? false, flying: a.flying ?? false }, snap: !(a.flying ?? false) });
        if (res.ok && res.id) this.adopt(inst, res.id, a.group);
        return true;
      }
      case "find": {
        let ids = a.tag !== undefined ? H.tagged(a.tag) : [];
        if (a.near) {
          const c = this.pos(inst, a.near.at, ctx);
          const r = this.num(inst, a.near.radius, ctx);
          ids = c ? (a.tag !== undefined ? ids.filter((id) => { const p = H.entityPosition(id); return p !== null && dist(p, c) <= r; }) : H.near(c, r, null)) : [];
        }
        inst.groups.set(a.into, new Set(ids));
        return true;
      }
      case "group": {
        const g = a.clear ? new Set<string>() : (inst.groups.get(a.name) ?? new Set<string>());
        eachT(a.target, (id) => g.add(id));
        inst.groups.set(a.name, g);
        return true;
      }
      case "moveTo": {
        const easing = a.easing ?? "easeInOut";
        const to = a.to !== undefined ? this.pos(inst, a.to, ctx) : null;
        eachT(a.target, (id) => {
          const cur = H.entityPosition(id);
          const p = to ?? (cur && a.by ? ([cur[0] + a.by[0], cur[1] + a.by[1], cur[2] + a.by[2]] as V3) : null);
          if (p) this.perform(inst, { op: "move", id, position: p, ticks: ticks(a.seconds), easing });
        });
        return true;
      }
      case "rotateTo": {
        const ax = isV3(a.axis) ? a.axis : (this.param(inst, a.axis.param) as V3);
        if (!isV3(ax)) return true;
        const deg = this.num(inst, a.degrees, ctx);
        eachT(a.target, (id) => this.perform(inst, { op: "rotate", id, axis: [ax[0], ax[1], ax[2]], degrees: deg, pivot: a.pivot ?? null, ticks: ticks(a.seconds), easing: a.easing ?? "easeInOut" }));
        return true;
      }
      case "resetPose":
        eachT(a.target, (id) => this.perform(inst, { op: "resetPose", id, ticks: a.seconds !== undefined ? ticks(a.seconds) : 0 }));
        return true;
      case "motion": {
        const vec = (v: V3 | { param: string } | undefined, d: V3): V3 => {
          const r = v === undefined ? d : isV3(v) ? v : this.param(inst, v.param);
          return isV3(r) ? [r[0], r[1], r[2]] : d;
        };
        const periodTicks = Math.max(3, Math.round(clamp(Math.abs(this.num(inst, a.period, ctx)), 0.1, 3600) * hz)) * (this.num(inst, a.period, ctx) < 0 ? -1 : 1);
        const op: HostOp = { op: "periodic", id: "", kind: a.kind, axis: vec(a.axis, [0, 1, 0]), periodTicks, degrees: a.degrees !== undefined ? this.num(inst, a.degrees, ctx) : 30, offset: vec(a.offset, [0, 1, 0]) };
        eachT(a.target, (id) => this.perform(inst, { ...op, id }));
        return true;
      }
      case "remove":
        eachT(a.target, (id) => {
          if (inst.spawned.delete(id)) this.spawnedWorld--;
          this.perform(inst, { op: "remove", id });
        });
        return true;
      case "restore":
        eachT(a.target, (id) => this.perform(inst, { op: "restore", id }));
        return true;
      case "show":
      case "hide": {
        const visible = a.type === "show";
        const users = a.players !== undefined ? this.players(inst, a.players, ctx) : null;
        eachT(a.target, (id) => {
          if (users === null) this.perform(inst, { op: "visibility", id, visible, userId: null });
          else for (const u of users) this.perform(inst, { op: "visibility", id, visible, userId: u });
        });
        return true;
      }
      case "setWeather":
        this.perform(inst, { op: "weather", kind: a.kind, intensity: clamp(this.num(inst, a.intensity, ctx), 0, 1) });
        return true;
      case "setTimeOfDay":
        this.perform(inst, { op: "timeOfDay", hours: clamp(this.num(inst, a.hours, ctx), 0, 23.99) });
        return true;
      case "setLakeFrozen":
        this.perform(inst, { op: "lakeFrozen", frozen: a.frozen });
        return true;
      case "sound": {
        const p = (a.at !== undefined ? this.pos(inst, a.at, ctx) : H.entityPosition(inst.self)) ?? [0, 0, 0];
        this.emitEvent({ type: "sound", name: a.name, position: p, volume: clamp(a.volume !== undefined ? this.num(inst, a.volume, ctx) : 1, 0, 1) });
        return true;
      }
      case "animate":
        eachT(a.target, (id) => this.emitEvent({ type: "anim", entityId: id, clip: a.clip, loop: a.loop ?? false }));
        return true;
      case "allowFlight":
        each(a.players, (pid) => this.perform(inst, { op: "flight", userId: pid, allowed: a.allowed }));
        return true;
      case "giveItem":
      case "takeItem": {
        const n = Math.round(a.count !== undefined ? this.num(inst, a.count, ctx) : 1);
        each(a.players, (pid) => {
          const item = this.item(inst, a.item);
          this.perform(inst, { op: "item", userId: pid, item, delta: a.type === "giveItem" ? n : -n });
          if (a.type === "giveItem") this.nextQueue.push({ type: "itemCollected", entity: ctx.entity, player: pid, name: item, values: { amount: n } });
        });
        return true;
      }
      case "addScore": {
        const n = this.num(inst, a.amount, ctx);
        if (this.round.phase !== "active") return true;
        each(a.players, (pid) => this.round.addScore(pid, n, H.tick));
        return true;
      }
      case "mount": {
        const id = this.targets(inst, a.target, ctx)[0];
        if (!id) return true;
        let ok = true;
        each(a.players, (pid) => {
          const r = this.perform(inst, { op: "mount", userId: pid, id });
          if (!r.ok) {
            ok = false;
            this.emitEvent({ type: "refused", targetId: id, reason: r.reason === "occupied" ? "occupied" : "notAllowed", userId: pid });
          }
        });
        return ok;
      }
      case "dismount":
        each(a.players, (pid) => this.perform(inst, { op: "dismount", userId: pid, reason: "player" }));
        return true;
      case "teleport": {
        const p = this.pos(inst, a.to, ctx);
        if (p) each(a.players, (pid) => this.perform(inst, { op: "teleport", userId: pid, position: p, yaw: null }));
        return true;
      }
      case "respawn": {
        const p = a.at !== undefined ? this.pos(inst, a.at, ctx) : null;
        each(a.players, (pid) => this.perform(inst, { op: "respawn", userId: pid, position: p }));
        return true;
      }
      case "toast":
      case "objective": {
        const users = a.players === "all" ? [null] : this.players(inst, a.players, ctx);
        for (const u of users)
          this.emitEvent(a.type === "toast" ? { type: "toast", text: a.text, kind: a.kind ?? "info", userId: u } : { type: "objective", text: a.text, userId: u });
        return true;
      }
      case "speed": {
        const m = clamp(this.num(inst, a.multiplier, ctx), 0.1, 3);
        each(a.players, (pid) => this.perform(inst, { op: "speed", userId: pid, multiplier: m, ticks: ticks(a.seconds) }));
        return true;
      }
      case "launch": {
        const v = isV3(a.velocity) ? a.velocity : this.param(inst, a.velocity.param);
        if (!isV3(v)) return true;
        const me = H.entityPosition(inst.self);
        each(a.players, (pid) => {
          let vel: V3 = [v[0], v[1], v[2]];
          const pp = H.player(pid)?.position;
          if (a.away && me && pp) {
            const dx = pp[0] - me[0];
            const dz = pp[2] - me[2];
            const l = Math.hypot(dx, dz) || 1;
            const h = Math.hypot(v[0], v[2]);
            vel = [(dx / l) * h, v[1], (dz / l) * h];
          }
          this.perform(inst, { op: "impulse", userId: pid, velocity: vel });
        });
        return true;
      }
      case "effect":
        each(a.players, (pid) => this.perform(inst, { op: "effect", userId: pid, effect: a.effect, ticks: ticks(a.seconds) }));
        return true;
      case "npcPath":
      case "npcPatrol": {
        const pts = a.points.map((p) => this.pos(inst, p, ctx)).filter((p): p is V3 => p !== null);
        const speed = clamp(this.num(inst, a.speed, ctx), 0, 40);
        eachT(a.target, (id) => this.perform(inst, { op: "npc", id, mode: { kind: "path", points: pts, loop: a.type === "npcPatrol" || (a.loop ?? false), speed } }));
        return true;
      }
      case "npcOrbit": {
        const c = this.pos(inst, a.centre, ctx);
        if (!c) return true;
        const mode = { kind: "orbit" as const, centre: c, radius: clamp(this.num(inst, a.radius, ctx), 0.5, 500), altitude: clamp(this.num(inst, a.altitude, ctx), 0, 200), speed: clamp(this.num(inst, a.speed, ctx), 0, 40), clockwise: a.clockwise ?? false };
        eachT(a.target, (id) => this.perform(inst, { op: "npc", id, mode }));
        return true;
      }
      case "npcFollow": {
        const pid = this.players(inst, a.players, ctx)[0];
        if (!pid) return true;
        const mode = { kind: "follow" as const, playerId: pid, distance: clamp(this.num(inst, a.distance, ctx), 0.5, 50), speed: clamp(this.num(inst, a.speed, ctx), 0, 40) };
        eachT(a.target, (id) => this.perform(inst, { op: "npc", id, mode }));
        return true;
      }
      case "npcIdle":
        eachT(a.target, (id) => this.perform(inst, { op: "npc", id, mode: { kind: "idle" } }));
        return true;
      case "npcReact": {
        const r = clamp(this.num(inst, a.radius, ctx), 0, 100);
        eachT(a.target, (id) => this.perform(inst, { op: "react", id, radius: r, reaction: a.reaction }));
        return true;
      }
      case "disposition":
        eachT(a.target, (id) => this.perform(inst, { op: "disposition", id, hostile: a.hostile }));
        return true;
      case "makeMountable": {
        const seats = Math.floor(clamp(a.seats !== undefined ? this.num(inst, a.seats, ctx) : 1, 1, 16));
        const preset = a.preset !== undefined ? this.eval(inst, a.preset, ctx) : undefined;
        eachT(a.target, (id) => this.perform(inst, { op: "mountable", id, model: a.model, seat: a.seat, seats: a.seats !== undefined ? seats : 0, ...(typeof preset === "string" && preset ? { preset } : {}) }));
        return true;
      }
      case "makeCheckpoint": {
        const index = Math.floor(this.num(inst, a.index, ctx));
        eachT(a.target, (id) => {
          const p = H.entityPosition(id) ?? [0, 0, 0];
          this.round.registerCheckpoint({ entityId: id, index, finish: a.finish ?? H.entityTags(id).includes("finish"), position: p });
          inst.checkpoints.add(id);
        });
        return true;
      }
      case "makeSpawnPoint":
        eachT(a.target, (id) => this.perform(inst, { op: "spawnPoint", id, anchorPrefix: a.anchor ?? null, vehicle: a.vehicle ?? null }));
        return true;
      case "makeRespawnPoint": {
        const id = this.targets(inst, a.target, ctx)[0];
        const p = id ? (H.anchorPosition(id, "respawn") ?? H.entityPosition(id)) : null;
        if (p && ctx.player) this.perform(inst, { op: "respawnPoint", userId: ctx.player, position: p });
        return true;
      }
      case "claim": {
        const pid = ctx.player;
        const id = this.targets(inst, a.target, ctx)[0];
        if (!pid || !id) return false;
        const policy = a.policy === undefined || a.policy === "rules" ? this.round.rules.collectibles : a.policy;
        if (H.isRemoved(id) || !this.round.claim(id, pid, policy)) {
          this.emitEvent({ type: "refused", targetId: id, reason: "alreadyClaimed", userId: pid });
          return false;
        }
        const amount = Math.round(a.amount !== undefined ? this.num(inst, a.amount, ctx) : this.round.rules.scoring.perCollectible);
        const item = a.item !== undefined ? this.item(inst, a.item) : "coin";
        this.log("claim", { id, pid, policy, amount });
        if (policy === "personal") this.perform(inst, { op: "visibility", id, visible: false, userId: pid });
        else this.perform(inst, { op: "remove", id });
        this.perform(inst, { op: "item", userId: pid, item, delta: amount });
        this.emitEvent({ type: "collected", entityId: id, userId: pid, item, amount });
        if (this.round.phase === "active") this.round.addScore(pid, amount, H.tick);
        this.nextQueue.push({ type: "itemCollected", entity: id, player: pid, name: item, values: { amount } });
        if (policy === "contested" && a.replace) this.replace(inst, id);
        return true;
      }
      case "assignTeam":
        each(a.players, (pid) => this.round.setTeam(pid, a.team));
        return true;
      case "checkpoint": {
        const id = this.hooks.checkpointByIndex(Math.floor(this.num(inst, a.index, ctx)));
        if (id) each(a.players, (pid) => this.hooks.checkpointReached(pid, id));
        return true;
      }
      case "finish":
        each(a.players, (pid) => this.hooks.finish(pid));
        return true;
      case "startRound":
        this.hooks.startRound(a.countdownSec !== undefined ? clamp(this.num(inst, a.countdownSec, ctx), 0, 60) : 3);
        return true;
      case "endRound":
        this.hooks.endRound();
        return true;
      case "resetRound":
        this.hooks.resetRound();
        return true;
      case "countdown": {
        const n = Math.floor(clamp(this.num(inst, a.seconds, ctx), 0, 60));
        for (let i = 0; i <= n; i++) {
          const text = i < n ? `${a.text ? `${a.text} ` : ""}${n - i}` : "Go!";
          const op: HostOp = { op: "emit", event: { type: "toast", text, kind: i < n ? "info" : "success", userId: null } };
          if (i === 0) this.performRaw(op);
          else this.delayed.push({ tick: H.tick + i * hz, seq: this.seq++, op });
        }
        return true;
      }
      case "setVar": {
        const k = this.varKey(inst, a.var, a.of, ctx);
        if (!k) return true;
        const d = inst.bound.program.vars.find((v) => v.name === a.var) ?? this.varDecls.get(a.var);
        const old = this.vars.get(k) ?? (d?.default as Value);
        let v: Value = a.value !== undefined ? this.eval(inst, a.value, ctx) : this.num(inst, { var: a.var, ...(a.of !== undefined ? { of: a.of } : {}) }, ctx) + this.num(inst, a.add as Expr, ctx);
        if (d?.type === "number" && typeof v === "number") v = clamp(v, d.min ?? -1e9, d.max ?? 1e9);
        if (d && typeof v !== d.type) return true;
        this.vars.set(k, v);
        if (old !== v) {
          this.log("var", { k, v });
          const owner = k.startsWith("e:") ? k.slice(2, k.indexOf("\u0000")) : null;
          this.nextQueue.push({ type: "varChanged", entity: owner, player: k.startsWith("p:") ? k.slice(2, k.indexOf("\u0000")) : ctx.player, name: a.var, values: { value: typeof v === "number" ? v : v === true ? 1 : 0 }, ...(owner ? { entities: [owner] } : {}) });
        }
        return true;
      }
      case "startTimer": {
        const t = Math.max(1, Math.round(clamp(this.num(inst, a.seconds, ctx), 0, 3600) * hz));
        inst.timers.set(a.name, { due: H.tick + t, period: a.repeat ? Math.max(3, t) : null });
        return true;
      }
      case "stopTimer":
        inst.timers.delete(a.name);
        return true;
      case "emit": {
        const ents = a.target !== undefined ? this.targets(inst, a.target, ctx) : undefined;
        this.nextQueue.push({ type: "signal", entity: inst.self, player: ctx.player, name: a.signal, ...(ents ? { entities: ents } : {}) });
        return true;
      }
      default:
        return true;
    }
  }

  private item(inst: Instance, r: ItemRef): string {
    if (typeof r === "string") return r;
    const v = this.param(inst, r.param);
    return typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v) ? v : "item";
  }

  private adopt(inst: Instance, id: string, group: string | undefined): void {
    inst.spawned.add(id);
    this.spawnedWorld++;
    if (group) {
      const g = inst.groups.get(group) ?? new Set<string>();
      g.add(id);
      inst.groups.set(group, g);
    }
  }

  /** Contested collectible taken: spawn a replacement copy (same prefab + behaviour) nearby. */
  private replace(inst: Instance, takenId: string): void {
    const prefab = this.host.prefabOf(takenId);
    const at = this.host.entityPosition(takenId);
    if (!prefab || !at) return;
    if (inst.spawned.size >= this.limits.maxSpawnsPerInstance || this.spawnedWorld >= this.limits.maxSpawnsWorld) return;
    const ang = this.rng.float() * Math.PI * 2;
    const r = 4 + this.rng.float() * 6;
    const res = this.perform(inst, { op: "spawn", prefab, position: [at[0] + Math.cos(ang) * r, at[1], at[2] + Math.sin(ang) * r], yaw: 0, tags: [...this.host.entityTags(takenId)], npc: null, snap: true });
    if (res.ok && res.id) {
      this.adopt(inst, res.id, undefined);
      this.cloneInstance(inst.key, res.id);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Diagnostics + log
  // -------------------------------------------------------------------------------------------

  private report(inst: Instance, code: string, severity: "error" | "warning", message: string, path: string, hint?: string): void {
    void hint;
    const d: BehaviourDiagnostic = { entityId: inst.self, key: inst.bound.key, ref: inst.bound.program.hash, severity, code, message, path };
    if (this.diags.some((x) => x.entityId === d.entityId && x.key === d.key && x.code === d.code)) return;
    this.diags.push(d);
    if (this.diags.length > 256) this.diags.shift();
    this.diagVersion++;
    this.log("diag", { key: inst.key, code });
  }

  diagnostics(): { version: number; list: readonly BehaviourDiagnostic[] } {
    return { version: this.diagVersion, list: this.diags };
  }

  log(kind: string, data: unknown): void {
    const tick = this.host.tick;
    this.hash = fnv1a(this.hash, `${tick}|${kind}|${canonicalJson(data)}`);
    this.logRing.push({ tick, kind, data });
    if (this.logRing.length > 1024) this.logRing.shift();
  }

  /** Rolling hash of every effect, claim, var change and score in order (determinism checks). */
  logHash(): string {
    return this.hash.toString(16).padStart(8, "0");
  }
  recentLog(): readonly LogEntry[] {
    return this.logRing;
  }
}

function dist(a: readonly number[], b: readonly number[]): number {
  return Math.hypot((a[0] as number) - (b[0] as number), (a[1] as number) - (b[1] as number), (a[2] as number) - (b[2] as number));
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function compare(a: Value, b: Value, op: string): boolean {
  if (typeof a === "number" && typeof b === "number") {
    switch (op) {
      case "==":
        return Math.abs(a - b) < 1e-9;
      case "!=":
        return Math.abs(a - b) >= 1e-9;
      case "<":
        return a < b;
      case "<=":
        return a <= b;
      case ">":
        return a > b;
      case ">=":
        return a >= b;
    }
  }
  const eq = JSON.stringify(a) === JSON.stringify(b);
  return op === "==" ? eq : op === "!=" ? !eq : false;
}
