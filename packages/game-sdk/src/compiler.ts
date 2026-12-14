/**
 * Compiler + validator: schema validation, static checks (references, types, budgets, bounded
 * loops) and lowering of each rule's action tree into a flat instruction list the interpreter can
 * suspend / resume at any instruction (waits, budgets). Binding an instance to a world checks
 * entity / child / anchor / tag references and the instance parameters.
 */
import { childrenOf, getEntity, prefabChildId, type WorldState } from "@buildparty/protocol";
import {
  type Action,
  BEHAVIOUR_SCHEMA_VERSION,
  BehaviourDoc,
  type Event,
  type Expr,
  type ParamDecl,
  type ParamValue,
  type PlayerSel,
  type Pos,
  type Pred,
  type Rule,
  SDK_MAJOR,
  type Target,
  type VarDecl,
} from "./schema.js";
import { type Diagnostic, diag, hasErrors, pathOf } from "./errors.js";
import { contentHashOfJson, type ContentHashString } from "./hash.js";

export interface CompileLimits {
  /** Events + predicates + actions per document. */
  maxNodes: number;
  maxRules: number;
  maxTimers: number;
  /** Entities one rule firing may spawn (count x enclosing repeats). */
  maxSpawnsPerFiring: number;
  /** Max iterations of one `repeat`. */
  maxRepeat: number;
  /** Max product of nested repeat counts. */
  maxRepeatProduct: number;
  maxDepth: number;
}

export const DEFAULT_LIMITS: Readonly<CompileLimits> = {
  maxNodes: 400,
  maxRules: 48,
  maxTimers: 16,
  maxSpawnsPerFiring: 32,
  maxRepeat: 100,
  maxRepeatProduct: 1000,
  maxDepth: 12,
};

/** Flat instruction form (one per action / control step). */
export type Instr =
  | { op: "act"; a: Action; path: string }
  | { op: "wait"; s: Expr }
  | { op: "jz"; c: Pred; to: number }
  | { op: "jmp"; to: number }
  | { op: "rep"; slot: number; n: Expr; to: number }
  | { op: "loop"; slot: number; to: number }
  | { op: "fork"; starts: number[] }
  | { op: "each"; sel: PlayerSel; start: number }
  | { op: "cool"; s: Expr; per: "global" | "player"; key: string }
  | { op: "stop" }
  | { op: "end" };

export interface CompiledRule {
  index: number;
  id: string;
  on: Event;
  cond: Pred | null;
  code: Instr[];
  slots: number;
  cooldownSec: number;
  once: Rule["once"] | null;
  when: NonNullable<Rule["when"]>;
}

export interface Program {
  hash: ContentHashString;
  name: string;
  sdkVersion: string;
  doc: BehaviourDoc;
  params: ParamDecl[];
  vars: VarDecl[];
  timers: string[];
  rules: CompiledRule[];
  stats: { nodes: number; instructions: number; maxSpawnsPerFiring: number; maxRepeatProduct: number };
  /** True when any rule changes round state (scores, claims, checkpoints, rounds): such edits queue mid-round. */
  affectsRound: boolean;
}

export type CompileResult = { ok: true; program: Program; diagnostics: Diagnostic[] } | { ok: false; diagnostics: Diagnostic[] };

type VT = "number" | "boolean" | "string" | "vec3" | "any";

const ROUND_ACTIONS = new Set<Action["type"]>(["addScore", "claim", "checkpoint", "finish", "startRound", "endRound", "resetRound", "makeCheckpoint", "assignTeam", "makeSpawnPoint"]);

function paramVT(p: ParamDecl): VT {
  return p.type === "number" ? "number" : p.type === "boolean" ? "boolean" : p.type === "vec3" ? "vec3" : "string";
}

function valueVT(v: ParamValue): VT {
  return typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : typeof v === "string" ? "string" : "vec3";
}

/** Raw JSON nesting cap for a behaviour document (the semantic action/predicate cap is `maxDepth`). */
const MAX_DOC_JSON_DEPTH = 128;

function jsonNestingExceeds(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop() as [unknown, number];
    if (v === null || typeof v !== "object") continue;
    if (d + 1 > max) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) if (child !== null && typeof child === "object") stack.push([child, d + 1]);
  }
  return false;
}

/** Validate and compile a behaviour document (JSON value or parsed object). */
export function compileBehaviour(input: unknown, opts: { limits?: Partial<CompileLimits> } = {}): CompileResult {
  const L: CompileLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const pre: Diagnostic[] = [];
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (o.schemaVersion !== undefined && o.schemaVersion !== BEHAVIOUR_SCHEMA_VERSION)
      return { ok: false, diagnostics: [diag("unsupportedSchemaVersion", "schemaVersion", `schemaVersion ${String(o.schemaVersion)} is not supported`, `use ${BEHAVIOUR_SCHEMA_VERSION}`)] };
    if (typeof o.sdkVersion === "string" && /^\d+\.\d+\.\d+$/.test(o.sdkVersion) && Number(o.sdkVersion.split(".")[0]) !== SDK_MAJOR)
      return { ok: false, diagnostics: [diag("unsupportedSdkVersion", "sdkVersion", `sdkVersion ${o.sdkVersion} is not supported by SDK major ${SDK_MAJOR}`, `use ${SDK_MAJOR}.x.y`)] };
  }
  // Iterative nesting guard BEFORE the recursive schema walk: a hostile document (deep `not` chains,
  // nested `seq`s) would otherwise overflow the stack instead of producing diagnostics.
  if (jsonNestingExceeds(input, MAX_DOC_JSON_DEPTH))
    return { ok: false, diagnostics: [diag("budgetDepth", "", `document nests deeper than ${MAX_DOC_JSON_DEPTH} levels`, "flatten nested actions / predicates")] };
  let parsed: ReturnType<typeof BehaviourDoc.safeParse>;
  try {
    parsed = BehaviourDoc.safeParse(input);
  } catch {
    return { ok: false, diagnostics: [diag("schema", "", "document could not be validated")] };
  }
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 32)) pre.push(diag("schema", pathOf(issue.path as (string | number)[]), issue.message));
    return { ok: false, diagnostics: pre };
  }
  const doc = parsed.data;
  const c = new Checker(doc, L);
  c.run();
  if (hasErrors(c.diags)) return { ok: false, diagnostics: c.diags };
  const rules = doc.rules.map((r, i) => lowerRule(r, i));
  const instructions = rules.reduce((n, r) => n + r.code.length, 0);
  const program: Program = {
    hash: contentHashOfJson(doc),
    name: doc.name,
    sdkVersion: doc.sdkVersion,
    doc,
    params: doc.params,
    vars: doc.vars,
    timers: doc.timers,
    rules,
    stats: { nodes: c.nodes, instructions, maxSpawnsPerFiring: c.maxSpawns, maxRepeatProduct: c.maxRepeatProduct },
    affectsRound: c.affectsRound,
  };
  return { ok: true, program, diagnostics: c.diags };
}

class Checker {
  diags: Diagnostic[] = [];
  nodes = 0;
  maxSpawns = 0;
  maxRepeatProduct = 1;
  affectsRound = false;
  private params = new Map<string, ParamDecl>();
  private vars = new Map<string, VarDecl>();
  private timers = new Set<string>();

  constructor(
    private readonly doc: BehaviourDoc,
    private readonly L: CompileLimits,
  ) {}

  private err(code: Diagnostic["code"], path: (string | number)[], msg: string, hint?: string): void {
    this.diags.push(diag(code, pathOf(path), msg, hint));
  }

  run(): void {
    const d = this.doc;
    for (const [i, p] of d.params.entries()) {
      if (this.params.has(p.name)) this.err("duplicateName", ["params", i, "name"], `duplicate param "${p.name}"`);
      this.params.set(p.name, p);
      const vt = paramVT(p);
      if (valueVT(p.default) !== vt) this.err("paramType", ["params", i, "default"], `default of "${p.name}" must be a ${vt}`);
      if (p.type === "number" && typeof p.default === "number") {
        if ((p.min !== undefined && p.default < p.min) || (p.max !== undefined && p.default > p.max)) this.err("paramRange", ["params", i, "default"], `default of "${p.name}" is outside [min, max]`);
      }
    }
    for (const [i, v] of d.vars.entries()) {
      if (this.vars.has(v.name)) this.err("duplicateName", ["vars", i, "name"], `duplicate var "${v.name}"`);
      this.vars.set(v.name, v);
      if (typeof v.default !== v.type) this.err("varType", ["vars", i, "default"], `default of var "${v.name}" must be a ${v.type}`);
      if (v.type !== "number" && (v.min !== undefined || v.max !== undefined)) this.err("varType", ["vars", i], `bounds only apply to number vars`);
    }
    if (d.timers.length > this.L.maxTimers) this.err("budgetTimers", ["timers"], `at most ${this.L.maxTimers} timers`);
    for (const [i, t] of d.timers.entries()) {
      if (this.timers.has(t)) this.err("duplicateName", ["timers", i], `duplicate timer "${t}"`);
      this.timers.add(t);
    }
    if (d.rules.length > this.L.maxRules) this.err("budgetRules", ["rules"], `at most ${this.L.maxRules} rules`);
    const ids = new Set<string>();
    for (const [i, r] of d.rules.entries()) {
      if (r.id !== undefined) {
        if (ids.has(r.id)) this.err("duplicateName", ["rules", i, "id"], `duplicate rule id "${r.id}"`);
        ids.add(r.id);
      }
      this.event(r.on, ["rules", i, "on"]);
      if (r.if) this.pred(r.if, ["rules", i, "if"], 1);
      const spawns = this.actions(r.do, ["rules", i, "do"], 1, 1);
      if (spawns > this.maxSpawns) this.maxSpawns = spawns;
      if (spawns > this.L.maxSpawnsPerFiring) this.err("budgetSpawns", ["rules", i, "do"], `one firing may spawn up to ${spawns} entities (limit ${this.L.maxSpawnsPerFiring})`, "lower spawn counts or repeat counts");
    }
    if (this.nodes > this.L.maxNodes) this.err("budgetNodes", [], `document has ${this.nodes} nodes (limit ${this.L.maxNodes})`, "split into several behaviours");
  }

  // ---- events ----
  private event(e: Event, path: (string | number)[]): void {
    this.nodes++;
    switch (e.type) {
      case "timer":
        if (!this.timers.has(e.name)) this.err("unknownTimer", [...path, "name"], `timer "${e.name}" is not declared`, "add it to `timers`");
        break;
      case "varChanged":
        if (!this.vars.has(e.var)) this.err("unknownVar", [...path, "var"], `var "${e.var}" is not declared`);
        break;
      case "proximity":
        if (e.target) this.target(e.target, [...path, "target"]);
        break;
      case "interact":
      case "triggerEnter":
      case "triggerLeave":
      case "collision":
      case "mounted":
      case "dismounted":
        if (e.target) this.target(e.target, [...path, "target"]);
        break;
      default:
        break;
    }
  }

  // ---- predicates ----
  private pred(p: Pred, path: (string | number)[], depth: number): void {
    this.nodes++;
    if (depth > this.L.maxDepth) {
      this.err("budgetDepth", path, `nesting deeper than ${this.L.maxDepth}`);
      return;
    }
    switch (p.type) {
      case "compare": {
        const a = this.expr(p.a, [...path, "a"]);
        const b = this.expr(p.b, [...path, "b"]);
        if (a !== "any" && b !== "any" && a !== b) this.err("typeMismatch", path, `cannot compare ${a} with ${b}`);
        if ((p.op === "<" || p.op === "<=" || p.op === ">" || p.op === ">=") && ((a !== "any" && a !== "number") || (b !== "any" && b !== "number")))
          this.err("typeMismatch", path, `"${p.op}" needs numbers`);
        break;
      }
      case "and":
        p.all.forEach((q, i) => this.pred(q, [...path, "all", i], depth + 1));
        break;
      case "or":
        p.any.forEach((q, i) => this.pred(q, [...path, "any", i], depth + 1));
        break;
      case "not":
        this.pred(p.not, [...path, "not"], depth + 1);
        break;
      case "hasTag":
        this.target(p.target, [...path, "target"]);
        break;
      case "distance":
        this.pos(p.from, [...path, "from"]);
        this.pos(p.to, [...path, "to"]);
        this.num(p.value, [...path, "value"]);
        break;
      case "hasItem":
        if (p.count !== undefined) this.num(p.count, [...path, "count"]);
        break;
      case "chance":
        this.num(p.p, [...path, "p"]);
        break;
      case "isRider":
      case "claimed":
        if (p.target) this.target(p.target, [...path, "target"]);
        break;
      case "hidden":
        this.target(p.target, [...path, "target"]);
        break;
      default:
        break;
    }
  }

  // ---- values ----
  private expr(e: Expr, path: (string | number)[]): VT {
    if (typeof e === "number") return "number";
    if (typeof e === "boolean") return "boolean";
    if (typeof e === "string") return "string";
    if (Array.isArray(e)) return "vec3";
    if ("param" in e) {
      const p = this.params.get(e.param);
      if (!p) {
        this.err("unknownParam", [...path, "param"], `param "${e.param}" is not declared`, "add it to `params`");
        return "any";
      }
      return paramVT(p);
    }
    if ("var" in e) {
      const v = this.vars.get(e.var);
      if (!v) {
        this.err("unknownVar", [...path, "var"], `var "${e.var}" is not declared`, "add it to `vars`");
        return "any";
      }
      if (e.of !== undefined) this.varOf(v, e.of, [...path, "of"]);
      return v.type;
    }
    if ("op" in e) {
      this.num(e.a, [...path, "a"]);
      this.num(e.b, [...path, "b"]);
      return "number";
    }
    if ("random" in e) {
      this.num(e.random[0], [...path, "random", 0]);
      this.num(e.random[1], [...path, "random", 1]);
      return "number";
    }
    if ("count" in e) {
      const q = e.count;
      if ("players" in q) this.players(q.players, [...path, "count", "players"]);
      return "number";
    }
    if ("score" in e) {
      this.players(e.score, [...path, "score"]);
      return "number";
    }
    if ("distance" in e) {
      this.pos(e.distance[0], [...path, "distance", 0]);
      this.pos(e.distance[1], [...path, "distance", 1]);
      return "number";
    }
    return "number"; // event fields, tick
  }

  private num(e: Expr, path: (string | number)[]): void {
    const t = this.expr(e, path);
    if (t !== "number" && t !== "any") this.err("typeMismatch", path, `expected a number, got ${t}`);
  }

  private varOf(v: VarDecl, of: Target | PlayerSel, path: (string | number)[]): void {
    const playerish = v.scope === "player" || v.scope === "team";
    if (v.scope === "round" || v.scope === "world") {
      this.err("invalidValue", path, `var "${v.name}" is ${v.scope}-scoped and has no owner; drop \`of\``);
      return;
    }
    if (playerish) {
      if (typeof of === "object" && !("team" in of) && !("within" in of)) this.err("invalidValue", path, `var "${v.name}" is ${v.scope}-scoped: \`of\` must select players`);
    } else if (typeof of === "string" ? of !== "self" && of !== "event" : !("id" in of || "tag" in of || "child" in of || "param" in of || "group" in of || "nearest" in of)) {
      this.err("invalidValue", path, `var "${v.name}" is entity-scoped: \`of\` must select an entity`);
    } else if (typeof of === "object") this.target(of as Target, path);
  }

  private target(t: Target, path: (string | number)[]): void {
    if (typeof t === "object" && "param" in t) {
      const p = this.params.get(t.param);
      if (!p) this.err("unknownParam", [...path, "param"], `param "${t.param}" is not declared`);
      else if (p.type !== "entity" && p.type !== "tag") this.err("paramType", [...path, "param"], `param "${t.param}" must be of type entity or tag to select entities`);
    }
  }

  private players(_s: PlayerSel, _path: (string | number)[]): void {
    // All player selectors are valid statically; team ids are checked against rules at runtime.
  }

  private pos(p: Pos, path: (string | number)[]): void {
    if (Array.isArray(p) || typeof p === "string") return;
    if ("param" in p) {
      const d = this.params.get(p.param);
      if (!d) this.err("unknownParam", [...path, "param"], `param "${p.param}" is not declared`);
      else if (d.type !== "vec3" && d.type !== "entity") this.err("paramType", [...path, "param"], `param "${p.param}" must be a vec3 or entity to give a position`);
      return;
    }
    this.target(p.at, [...path, "at"]);
  }

  /** Bounded count: literal or param with a max. Returns the static upper bound or null. */
  private bound(e: Expr | undefined, path: (string | number)[], limit: number, what: string, code: Diagnostic["code"]): number {
    if (e === undefined) return 1;
    if (typeof e === "number") {
      if (!Number.isInteger(e) || e < 0) this.err("invalidValue", path, `${what} must be a non-negative integer`);
      if (e > limit) this.err(code, path, `${what} ${e} exceeds the limit ${limit}`);
      return e;
    }
    if (typeof e === "object" && !Array.isArray(e) && "param" in e) {
      const p = this.params.get(e.param);
      if (!p) {
        this.err("unknownParam", [...path, "param"], `param "${e.param}" is not declared`);
        return 1;
      }
      if (p.type !== "number") this.err("paramType", path, `param "${e.param}" must be a number`);
      if (p.max === undefined || p.max > limit) {
        this.err("unboundedLoop", path, `${what} from param "${e.param}" needs a declared max <= ${limit}`, `set params.${e.param}.max`);
        return limit;
      }
      return p.max;
    }
    this.err("unboundedLoop", path, `${what} must be a literal or a bounded param`, "use a number literal");
    return limit;
  }

  /** Returns max spawns of this list. */
  private actions(list: readonly Action[], path: (string | number)[], depth: number, mult: number): number {
    let spawns = 0;
    list.forEach((a, i) => {
      spawns += this.action(a, [...path, i], depth, mult);
    });
    return spawns;
  }

  private action(a: Action, path: (string | number)[], depth: number, mult: number): number {
    this.nodes++;
    if (depth > this.L.maxDepth) {
      this.err("budgetDepth", path, `nesting deeper than ${this.L.maxDepth}`);
      return 0;
    }
    if (ROUND_ACTIONS.has(a.type)) this.affectsRound = true;
    const P = (k: string) => [...path, k];
    switch (a.type) {
      case "spawn": {
        this.pos(a.at, P("at"));
        if (a.yaw !== undefined) this.num(a.yaw, P("yaw"));
        if (a.spread !== undefined) this.num(a.spread, P("spread"));
        const n = this.bound(a.count, P("count"), this.L.maxSpawnsPerFiring, "spawn count", "budgetSpawns");
        return n * mult;
      }
      case "npcSpawn":
        this.pos(a.at, P("at"));
        return mult;
      case "find":
        if (a.near) {
          this.pos(a.near.at, [...path, "near", "at"]);
          this.num(a.near.radius, [...path, "near", "radius"]);
        }
        return 0;
      case "group":
      case "remove":
      case "restore":
      case "animate":
      case "npcIdle":
      case "disposition":
      case "makeRespawnPoint":
        this.target(a.target, P("target"));
        return 0;
      case "show":
      case "hide":
        this.target(a.target, P("target"));
        return 0;
      case "moveTo":
        this.target(a.target, P("target"));
        if (a.to === undefined && a.by === undefined) this.err("invalidValue", path, "moveTo needs `to` or `by`");
        if (a.to !== undefined) this.pos(a.to, P("to"));
        this.num(a.seconds, P("seconds"));
        return 0;
      case "rotateTo":
        this.target(a.target, P("target"));
        if (!Array.isArray(a.axis)) {
          const p = this.params.get(a.axis.param);
          if (!p) this.err("unknownParam", [...path, "axis", "param"], `param "${a.axis.param}" is not declared`);
          else if (p.type !== "vec3") this.err("paramType", [...path, "axis"], `axis param must be a vec3`);
        }
        this.num(a.degrees, P("degrees"));
        this.num(a.seconds, P("seconds"));
        return 0;
      case "resetPose":
        this.target(a.target, P("target"));
        if (a.seconds !== undefined) this.num(a.seconds, P("seconds"));
        return 0;
      case "motion":
        this.target(a.target, P("target"));
        this.num(a.period, P("period"));
        if (a.degrees !== undefined) this.num(a.degrees, P("degrees"));
        for (const k of ["axis", "offset"] as const) {
          const v = a[k];
          if (v !== undefined && !Array.isArray(v)) {
            const p = this.params.get(v.param);
            if (!p) this.err("unknownParam", [...path, k, "param"], `param "${v.param}" is not declared`);
            else if (p.type !== "vec3") this.err("paramType", [...path, k], `${k} param must be a vec3`);
          }
        }
        if (typeof a.period === "number" && a.period < 0.1) this.err("invalidValue", P("period"), "period must be >= 0.1 s");
        return 0;
      case "setWeather":
        this.num(a.intensity, P("intensity"));
        return 0;
      case "setTimeOfDay":
        this.num(a.hours, P("hours"));
        return 0;
      case "sound":
        if (a.at !== undefined) this.pos(a.at, P("at"));
        if (a.volume !== undefined) this.num(a.volume, P("volume"));
        return 0;
      case "giveItem":
      case "takeItem":
        if (a.count !== undefined) this.num(a.count, P("count"));
        return 0;
      case "addScore":
        this.num(a.amount, P("amount"));
        return 0;
      case "mount":
        this.target(a.target, P("target"));
        return 0;
      case "teleport":
        this.pos(a.to, P("to"));
        return 0;
      case "respawn":
        if (a.at !== undefined) this.pos(a.at, P("at"));
        return 0;
      case "speed":
        this.num(a.multiplier, P("multiplier"));
        this.num(a.seconds, P("seconds"));
        return 0;
      case "effect":
        this.num(a.seconds, P("seconds"));
        return 0;
      case "launch":
        if (!Array.isArray(a.velocity)) {
          const p = this.params.get(a.velocity.param);
          if (!p) this.err("unknownParam", [...path, "velocity", "param"], `param "${a.velocity.param}" is not declared`);
          else if (p.type !== "vec3") this.err("paramType", [...path, "velocity"], "velocity param must be a vec3");
        }
        return 0;
      case "npcPath":
      case "npcPatrol":
        this.target(a.target, P("target"));
        a.points.forEach((p, i) => this.pos(p, [...path, "points", i]));
        this.num(a.speed, P("speed"));
        return 0;
      case "npcOrbit":
        this.target(a.target, P("target"));
        this.pos(a.centre, P("centre"));
        this.num(a.radius, P("radius"));
        this.num(a.altitude, P("altitude"));
        this.num(a.speed, P("speed"));
        return 0;
      case "npcFollow":
        this.target(a.target, P("target"));
        this.num(a.distance, P("distance"));
        this.num(a.speed, P("speed"));
        return 0;
      case "npcReact":
        this.target(a.target, P("target"));
        this.num(a.radius, P("radius"));
        return 0;
      case "makeMountable":
        this.target(a.target, P("target"));
        if (a.seats !== undefined) this.bound(a.seats, P("seats"), 16, "seats", "invalidValue");
        if (a.preset !== undefined) this.expr(a.preset, P("preset"));
        return 0;
      case "makeCheckpoint":
        this.target(a.target, P("target"));
        this.num(a.index, P("index"));
        return 0;
      case "makeSpawnPoint":
        this.target(a.target, P("target"));
        return 0;
      case "claim":
        this.target(a.target, P("target"));
        if (a.amount !== undefined) this.num(a.amount, P("amount"));
        return 0;
      case "checkpoint":
        this.num(a.index, P("index"));
        return 0;
      case "startRound":
        if (a.countdownSec !== undefined) this.num(a.countdownSec, P("countdownSec"));
        return 0;
      case "countdown":
        this.bound(a.seconds, P("seconds"), 60, "countdown seconds", "invalidValue");
        return 0;
      case "seq":
        return this.actions(a.do, P("do"), depth + 1, mult);
      case "parallel": {
        let s = 0;
        a.branches.forEach((b, i) => {
          s += this.actions(b, [...path, "branches", i], depth + 1, mult);
        });
        return s;
      }
      case "wait":
        this.num(a.seconds, P("seconds"));
        if (typeof a.seconds === "number" && (a.seconds < 0 || a.seconds > 3600)) this.err("invalidValue", P("seconds"), "wait must be within 0..3600 s");
        return 0;
      case "repeat": {
        const n = this.bound(a.times, P("times"), this.L.maxRepeat, "repeat count", "budgetRepeat");
        const m = mult * Math.max(1, n);
        if (m > this.maxRepeatProduct) this.maxRepeatProduct = m;
        if (m > this.L.maxRepeatProduct) this.err("budgetRepeat", P("times"), `nested repeats run up to ${m} iterations (limit ${this.L.maxRepeatProduct})`);
        return this.actions(a.do, P("do"), depth + 1, m);
      }
      case "if":
        this.pred(a.cond, P("cond"), depth + 1);
        return Math.max(this.actions(a.then, P("then"), depth + 1, mult), a.else ? this.actions(a.else, P("else"), depth + 1, mult) : 0);
      case "forEach":
        // Per-player bodies: the runtime spawn budget caps spawns across players.
        return this.actions(a.do, P("do"), depth + 1, mult);
      case "cooldown":
        this.num(a.seconds, P("seconds"));
        return 0;
      case "setVar": {
        const v = this.vars.get(a.var);
        if (!v) {
          this.err("unknownVar", P("var"), `var "${a.var}" is not declared`, "add it to `vars`");
          return 0;
        }
        if (a.of !== undefined) this.varOf(v, a.of, P("of"));
        if ((a.value === undefined) === (a.add === undefined)) this.err("invalidValue", path, "setVar needs exactly one of `value` or `add`");
        if (a.value !== undefined) {
          const t = this.expr(a.value, P("value"));
          if (t !== "any" && t !== v.type) this.err("varType", P("value"), `var "${a.var}" is a ${v.type}, got ${t}`);
        }
        if (a.add !== undefined) {
          if (v.type !== "number") this.err("varType", P("add"), `can only add to number vars`);
          this.num(a.add, P("add"));
        }
        return 0;
      }
      case "startTimer":
        if (!this.timers.has(a.name)) this.err("unknownTimer", P("name"), `timer "${a.name}" is not declared`, "add it to `timers`");
        this.num(a.seconds, P("seconds"));
        if (a.repeat && typeof a.seconds === "number" && a.seconds < 0.1) this.err("invalidValue", P("seconds"), "repeating timers need >= 0.1 s");
        return 0;
      case "stopTimer":
        if (!this.timers.has(a.name)) this.err("unknownTimer", P("name"), `timer "${a.name}" is not declared`);
        return 0;
      case "emit":
        if (a.target) this.target(a.target, P("target"));
        return 0;
      default:
        return 0;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Lowering
// ---------------------------------------------------------------------------------------------

function lowerRule(r: Rule, index: number): CompiledRule {
  const code: Instr[] = [];
  const deferred: { at: number; body: readonly Action[]; patch: (pc: number) => void }[] = [];
  let slots = 0;
  const base = `rules[${index}].do`;

  const emitList = (list: readonly Action[], path: string, depth: number): void => {
    list.forEach((a, i) => emit(a, `${path}[${i}]`, depth));
  };
  const emit = (a: Action, path: string, depth: number): void => {
    switch (a.type) {
      case "seq":
        emitList(a.do, `${path}.do`, depth);
        return;
      case "wait":
        code.push({ op: "wait", s: a.seconds });
        return;
      case "stop":
        code.push({ op: "stop" });
        return;
      case "cooldown":
        code.push({ op: "cool", s: a.seconds, per: a.per ?? "global", key: a.key ?? path });
        return;
      case "if": {
        const jz: Instr = { op: "jz", c: a.cond, to: -1 };
        code.push(jz);
        emitList(a.then, `${path}.then`, depth + 1);
        if (a.else && a.else.length) {
          const jmp: Instr = { op: "jmp", to: -1 };
          code.push(jmp);
          jz.to = code.length;
          emitList(a.else, `${path}.else`, depth + 1);
          jmp.to = code.length;
        } else jz.to = code.length;
        return;
      }
      case "repeat": {
        const slot = slots++;
        const rep: Instr = { op: "rep", slot, n: a.times, to: -1 };
        code.push(rep);
        const start = code.length;
        emitList(a.do, `${path}.do`, depth + 1);
        code.push({ op: "loop", slot, to: start });
        rep.to = code.length;
        return;
      }
      case "parallel": {
        const fork: Instr & { op: "fork" } = { op: "fork", starts: [] };
        code.push(fork);
        a.branches.forEach((b, bi) => {
          deferred.push({ at: code.length, body: b, patch: (pc) => fork.starts.push(pc) });
          void bi;
        });
        return;
      }
      case "forEach": {
        const each: Instr & { op: "each" } = { op: "each", sel: a.players, start: -1 };
        code.push(each);
        deferred.push({ at: code.length, body: a.do, patch: (pc) => (each.start = pc) });
        return;
      }
      default:
        code.push({ op: "act", a, path });
    }
  };

  emitList(r.do, base, 0);
  code.push({ op: "end" });
  // Child bodies (parallel branches / forEach bodies) are appended as subroutines ending in `end`.
  for (let k = 0; k < deferred.length; k++) {
    const d = deferred[k]!;
    d.patch(code.length);
    emitList(d.body, `${base}~${k}`, 1);
    code.push({ op: "end" });
  }
  return {
    index,
    id: r.id ?? `r${index}`,
    on: r.on,
    cond: r.if ?? null,
    code,
    slots,
    cooldownSec: r.cooldownSec ?? 0,
    once: r.once ?? null,
    when: r.when ?? "always",
  };
}

// ---------------------------------------------------------------------------------------------
// Binding (instance + world references)
// ---------------------------------------------------------------------------------------------

/** What the binder needs to know about the world. */
export interface WorldIndex {
  hasEntity(id: string): boolean;
  /** Prefab child id of `rootId` for part `key`, or null. */
  childOf(rootId: string, key: string): string | null;
  /** Anchor on the entity or one of its descendants. */
  hasAnchor(id: string, anchor: string): boolean;
  anchorsOf(id: string): string[];
  tagExists(tag: string): boolean;
  hasPrefab?(id: string): boolean;
}

export function worldIndexFromState(state: WorldState, opts: { prefabs?: (id: string) => boolean; extraTags?: readonly string[] } = {}): WorldIndex {
  const tags = new Set<string>(opts.extraTags ?? []);
  for (const e of Object.values(state.entities)) for (const t of e.tags) tags.add(t);
  const descendants = (id: string): string[] => {
    const out: string[] = [];
    const stack = [id];
    for (let guard = 0; stack.length && guard < 4096; guard++) {
      const cur = stack.pop() as string;
      out.push(cur);
      for (const c of childrenOf(state, cur)) stack.push(c);
    }
    return out;
  };
  const idx: WorldIndex = {
    hasEntity: (id) => getEntity(state, id) !== undefined,
    childOf: (rootId, key) => {
      const id = prefabChildId(rootId, key);
      return getEntity(state, id) ? id : null;
    },
    hasAnchor: (id, anchor) => descendants(id).some((d) => Object.prototype.hasOwnProperty.call(getEntity(state, d)?.anchors ?? {}, anchor)),
    anchorsOf: (id) => [...new Set(descendants(id).flatMap((d) => Object.keys(getEntity(state, d)?.anchors ?? {})))].sort(),
    tagExists: (t) => tags.has(t),
  };
  if (opts.prefabs) idx.hasPrefab = opts.prefabs;
  return idx;
}

export interface BoundInstance {
  entityId: string;
  key: string;
  program: Program;
  params: Record<string, ParamValue>;
}

/**
 * Bind a compiled program to an entity with instance parameters. Unknown / ill-typed / out-of-range
 * parameters and references to missing entities, prefab parts or anchors are errors; unknown tags
 * are warnings (tags may appear later as the world evolves).
 */
export function bindBehaviour(
  program: Program,
  inst: { entityId: string; key: string; params: Record<string, unknown> },
  world: WorldIndex,
): { ok: true; bound: BoundInstance; diagnostics: Diagnostic[] } | { ok: false; diagnostics: Diagnostic[] } {
  const ds: Diagnostic[] = [];
  const params: Record<string, ParamValue> = {};
  for (const p of program.params) params[p.name] = p.default;
  const decls = new Map(program.params.map((p) => [p.name, p]));
  for (const [k, v] of Object.entries(inst.params)) {
    const d = decls.get(k);
    if (!d) {
      // Procgen hooks carry descriptive params the doc may not use: ignore silently.
      continue;
    }
    const want = paramVT(d);
    const got: VT = typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : typeof v === "string" ? "string" : Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number") ? "vec3" : "any";
    if (got !== want) {
      ds.push(diag("paramType", `params.${k}`, `param "${k}" must be a ${want}`));
      continue;
    }
    if (d.type === "number" && typeof v === "number" && ((d.min !== undefined && v < d.min) || (d.max !== undefined && v > d.max))) {
      ds.push(diag("paramRange", `params.${k}`, `param "${k}" = ${v} is outside [${d.min ?? "-inf"}, ${d.max ?? "inf"}]`));
      continue;
    }
    params[k] = v as ParamValue;
  }
  const self = inst.entityId;
  if (!world.hasEntity(self)) ds.push(diag("unknownEntity", "", `entity "${self}" does not exist`));
  const checkTarget = (t: Target | undefined, path: string): string | null => {
    if (t === undefined || t === "self") return self;
    if (t === "event") return null;
    if ("id" in t) {
      if (!world.hasEntity(t.id)) ds.push(diag("unknownEntity", path, `entity "${t.id}" does not exist`, "use an existing entity id"));
      return t.id;
    }
    if ("child" in t) {
      const c = world.childOf(self, t.child);
      if (!c) ds.push(diag("unknownChild", path, `"${self}" has no part "${t.child}"`));
      return c;
    }
    if ("tag" in t || "nearest" in t) {
      const tag = "tag" in t ? t.tag : t.nearest;
      if (!world.tagExists(tag)) ds.push(diag("unknownTag", path, `no entity has tag "${tag}" yet`, undefined, "warning"));
      return null;
    }
    if ("param" in t) {
      const v = params[t.param];
      const d = decls.get(t.param);
      if (d?.type === "entity" && typeof v === "string" && v !== "") {
        if (!world.hasEntity(v)) ds.push(diag("unknownEntity", path, `entity "${v}" (param ${t.param}) does not exist`));
        return v;
      }
      if (d?.type === "tag" && typeof v === "string" && v !== "" && !world.tagExists(v)) ds.push(diag("unknownTag", path, `no entity has tag "${v}" yet`, undefined, "warning"));
      return null;
    }
    return null;
  };
  const checkAnchor = (owner: string | null, anchor: string | undefined, path: string, prefix = false): void => {
    if (!owner || anchor === undefined || !world.hasEntity(owner)) return;
    const ok = prefix ? world.anchorsOf(owner).some((a) => a.startsWith(anchor)) : world.hasAnchor(owner, anchor);
    if (!ok) ds.push(diag("unknownAnchor", path, `"${owner}" has no anchor "${anchor}"`, `anchors: ${world.anchorsOf(owner).join(", ") || "none"}`));
  };
  const checkPos = (p: Pos | undefined, path: string): void => {
    if (p === undefined || Array.isArray(p) || typeof p === "string") return;
    if ("param" in p) {
      const v = params[p.param];
      if (decls.get(p.param)?.type === "entity" && typeof v === "string" && v !== "" && !world.hasEntity(v)) ds.push(diag("unknownEntity", path, `entity "${v}" does not exist`));
      return;
    }
    const owner = checkTarget(p.at, `${path}.at`);
    checkAnchor(owner, p.anchor, `${path}.anchor`);
  };
  const walkPred = (q: Pred, path: string): void => {
    switch (q.type) {
      case "and":
        q.all.forEach((x, i) => walkPred(x, `${path}.all[${i}]`));
        break;
      case "or":
        q.any.forEach((x, i) => walkPred(x, `${path}.any[${i}]`));
        break;
      case "not":
        walkPred(q.not, `${path}.not`);
        break;
      case "hasTag":
      case "hidden":
        checkTarget(q.target, `${path}.target`);
        break;
      case "distance":
        checkPos(q.from, `${path}.from`);
        checkPos(q.to, `${path}.to`);
        break;
      default:
        break;
    }
  };
  const walk = (list: readonly Action[], path: string): void => {
    list.forEach((a, i) => {
      const p = `${path}[${i}]`;
      const rec = a as unknown as Record<string, unknown>;
      let owner: string | null = null;
      if ("target" in rec && rec.target !== undefined) owner = checkTarget(rec.target as Target, `${p}.target`);
      for (const k of ["at", "to", "centre"] as const) if (k in rec && rec[k] !== undefined && (a.type !== "moveTo" || k === "to")) checkPos(rec[k] as Pos, `${p}.${k}`);
      switch (a.type) {
        case "makeMountable":
          checkAnchor(owner, a.seats !== undefined ? `${a.seat}1` : a.seat, `${p}.seat`, a.seats !== undefined);
          break;
        case "makeSpawnPoint":
          checkAnchor(owner, a.anchor, `${p}.anchor`, true);
          break;
        case "rotateTo":
          if (typeof a.pivot === "string") checkAnchor(owner, a.pivot, `${p}.pivot`);
          break;
        case "spawn":
        case "npcSpawn":
          if (world.hasPrefab && !world.hasPrefab(a.prefab)) ds.push(diag("unknownPrefab", `${p}.prefab`, `unknown prefab "${a.prefab}"`));
          break;
        case "npcPath":
        case "npcPatrol":
          a.points.forEach((q, j) => checkPos(q, `${p}.points[${j}]`));
          break;
        case "seq":
        case "repeat":
        case "forEach":
          walk(a.do, `${p}.do`);
          break;
        case "parallel":
          a.branches.forEach((b, j) => walk(b, `${p}.branches[${j}]`));
          break;
        case "if":
          walkPred(a.cond, `${p}.cond`);
          walk(a.then, `${p}.then`);
          if (a.else) walk(a.else, `${p}.else`);
          break;
        default:
          break;
      }
    });
  };
  program.doc.rules.forEach((r, i) => {
    const on = r.on as Event & { target?: Target };
    if ("target" in on && on.target !== undefined) checkTarget(on.target, `rules[${i}].on.target`);
    if (on.type === "proximity" && typeof on.subject === "object" && !world.tagExists(on.subject.tag))
      ds.push(diag("unknownTag", `rules[${i}].on.subject`, `no entity has tag "${on.subject.tag}" yet`, undefined, "warning"));
    if (r.if) walkPred(r.if, `rules[${i}].if`);
    walk(r.do, `rules[${i}].do`);
  });
  if (hasErrors(ds)) return { ok: false, diagnostics: ds };
  return { ok: true, bound: { entityId: self, key: inst.key, program, params }, diagnostics: ds };
}
