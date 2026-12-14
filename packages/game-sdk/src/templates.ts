/**
 * Template library: one call expands to behaviour graphs (documents attached to entities) plus a
 * game-rules patch. Templates are ordinary SDK documents; nothing here runs at play time.
 */
import { canonicalJson, type Change, type Environment, type GameRules, getEntity, prefabChildId, utf8Encode, type WorldState, childrenOf } from "@buildparty/protocol";
import { builtinDoc, doc } from "./builtins.js";
import { type Diagnostic, diag } from "./errors.js";
import { contentHashOfJson, sha256Hex } from "./hash.js";
import type { Action, BehaviourDoc, ParamValue, Rule } from "./schema.js";

export interface TemplateExpansion {
  template: TemplateId;
  behaviours: { entityId: string; key: string; doc: BehaviourDoc; params: Record<string, ParamValue> }[];
  /** Rules fields to set (dotted `rules.set` paths -> values). */
  rules: Record<string, unknown>;
  /** Committed environment fields (only for templates asked to persist). */
  environment: Partial<Environment>;
  notes: string[];
}

export const TEMPLATE_IDS = [
  "drawbridge",
  "patrolCircle",
  "friendlyMount",
  "grantFlight",
  "treasureHunt",
  "frozenLake",
  "race",
  "obstacleCourse",
  "farm",
  "amusementRide",
  "npcQuest",
  "teamCapture",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** Parameter documentation per template (name: type = default — meaning). */
export const TEMPLATE_PARAMS: Record<TemplateId, string[]> = {
  drawbridge: ["bridge: entity — the hinged deck, or a castle / standalone `drawbridge` prefab (its hinged deck part is used)", "raiseTag: tag = '' — raise automatically while an entity with this tag is near (e.g. dragon)", "raiseRadius: number = 25", "durationS: number = 2.5", "closedDeg: number = -82"],
  patrolCircle: ["entity: entity — the creature / NPC", "radius: number = 20", "altitude: number = 12 — above the centre", "speed: number = 8", "centre: vec3 = entity position"],
  friendlyMount: ["entity: entity", "kind: 'dragon' | 'horse' | 'kart' = dragon", "patrolRadius: number = 0 — >0 also circles when unridden", "altitude: number = 12"],
  grantFlight: ["entity: entity — shrine / lever that toggles flight for everyone", "durationS: number = 0 — 0 = until toggled off"],
  treasureHunt: ["chests: entity[] | chestTag: tag = treasure-chest", "coins: number = 100", "winCount: number = 5 — first to this many chests wins", "policy: 'personal' | 'contested' = personal", "replace: boolean = false — contested: a replacement chest spawns nearby", "proximity: boolean = false — open by walking up instead of interacting", "radius: number = 2.5", "durationSec: number | null = 300"],
  frozenLake: ["entity: entity — any controller entity (e.g. a lake marker)", "snow: number = 0.8 — snow intensity", "thawOnInteract: boolean = true — interacting thaws / refreezes", "commit: boolean = false — also write snow + lakeFrozen into the environment"],
  race: ["track: entity — race-track root (checkpoints + start grid parts)", "laps: number = 3", "vehicle: 'kart' | 'hover-kart' | 'none' = kart", "powerUps: boolean = true — checkpoints grant boost / slick / shield", "durationSec: number = 600"],
  obstacleCourse: ["checkpoints: entity[] (in order)", "finish: entity", "start: entity | null", "hazardTag: tag = hazard — touching respawns at the last checkpoint", "durationSec: number = 600"],
  farm: ["plots: entity[] | plotTag: tag = crop", "growS: number = 20", "points: number = 10", "durationSec: number = 180"],
  amusementRide: ["ride: entity — carousel / ferris-wheel root", "periodS: number = 12"],
  npcQuest: ["npc: entity", "item: name = key", "itemEntity: entity | null — the pickup to fetch", "reward: number = 50", "ask: string", "thanks: string"],
  teamCapture: ["zone: entity", "radius: number = 6", "teams: [{id,name,colour}] = red / blue", "target: number = 100 — first team to this score wins"],
};

type P = Record<string, unknown>;

function str(p: P, k: string, d: string): string {
  return typeof p[k] === "string" ? (p[k] as string) : d;
}
function num(p: P, k: string, d: number): number {
  return typeof p[k] === "number" && Number.isFinite(p[k]) ? (p[k] as number) : d;
}
function bool(p: P, k: string, d: boolean): boolean {
  return typeof p[k] === "boolean" ? (p[k] as boolean) : d;
}
function ids(p: P, k: string): string[] {
  return Array.isArray(p[k]) ? (p[k] as unknown[]).filter((x): x is string => typeof x === "string") : [];
}

function tagged(state: WorldState, tag: string): string[] {
  return Object.keys(state.entities)
    .filter((id) => (state.entities[id] as { tags: string[] }).tags.includes(tag))
    .sort();
}

/** Every entity in the subtree of `root` (excl.) carrying `tag`, sorted. */
function subtreeWithTag(state: WorldState, root: string, tag: string): string[] {
  const out: string[] = [];
  const stack = [...childrenOf(state, root)];
  for (let g = 0; stack.length && g < 4096; g++) {
    const id = stack.pop() as string;
    if (getEntity(state, id)?.tags.includes(tag)) out.push(id);
    stack.push(...childrenOf(state, id));
  }
  return out.sort();
}

/** First entity in the subtree of `root` (incl.) carrying `tag`. */
function partWithTag(state: WorldState, root: string, tag: string): string | null {
  const stack = [root];
  for (let g = 0; stack.length && g < 4096; g++) {
    const id = stack.shift() as string;
    if (getEntity(state, id)?.tags.includes(tag)) return id;
    stack.push(...[...childrenOf(state, id)].sort());
  }
  return null;
}

/**
 * The hinged deck of a drawbridge: the entity itself or the first part under it tagged
 * `drawbridge` that actually swings (tagged `hinged` / `kinematic`, or carrying the built-in
 * `drawbridge` hook). The standalone library prefab's ROOT is a static frame also tagged
 * `drawbridge`; the castle's root has no such tag. Falls back to any `drawbridge`-tagged part.
 */
function drawbridgeDeck(state: WorldState, root: string): string | null {
  const stack = [root];
  for (let g = 0; stack.length && g < 4096; g++) {
    const id = stack.shift() as string;
    const e = getEntity(state, id);
    if (e && e.tags.includes("drawbridge") && (e.tags.includes("hinged") || e.tags.includes("kinematic") || e.behaviours.some((b) => b.key === "drawbridge"))) return id;
    stack.push(...[...childrenOf(state, id)].sort());
  }
  return partWithTag(state, root, "drawbridge");
}

function need(state: WorldState, id: string | null | undefined, what: string, ds: Diagnostic[]): id is string {
  if (!id || !getEntity(state, id)) {
    ds.push(diag("unknownEntity", what, `entity "${id ?? ""}" does not exist`));
    return false;
  }
  return true;
}

const toggleRide: Rule = { id: "ride", on: { type: "interact" }, cooldownSec: 0.3, do: [{ type: "if", cond: { type: "isRider" }, then: [{ type: "dismount", players: "event" }], else: [{ type: "mount", players: "event", target: "self" }] }] };

/** Expand a template against a world. */
export function expandTemplate(id: TemplateId, params: P, state: WorldState): { ok: true; expansion: TemplateExpansion } | { ok: false; diagnostics: Diagnostic[] } {
  const ds: Diagnostic[] = [];
  const x: TemplateExpansion = { template: id, behaviours: [], rules: {}, environment: {}, notes: [] };
  const attach = (entityId: string, key: string, d: BehaviourDoc, prm: Record<string, ParamValue> = {}) => x.behaviours.push({ entityId, key, doc: d, params: prm });
  switch (id) {
    case "drawbridge": {
      let bridge = str(params, "bridge", "");
      if (bridge && getEntity(state, bridge)) bridge = drawbridgeDeck(state, bridge) ?? bridge;
      if (!need(state, bridge, "bridge", ds)) break;
      const base = builtinDoc("drawbridge");
      const raiseTag = str(params, "raiseTag", "");
      const rules = [...base.rules];
      const vars = [...base.vars];
      if (raiseTag) {
        vars.push({ name: "autoRaised", scope: "entity", type: "boolean", default: false });
        const r = num(params, "raiseRadius", 25);
        rules.push(
          {
            id: "proxRaise",
            on: { type: "proximity", subject: { tag: raiseTag }, radius: r, edge: "enter" },
            if: { type: "compare", op: "==", a: { var: "open" }, b: true },
            do: [{ type: "setVar", var: "autoRaised", value: true }, { type: "emit", signal: "close", target: "self" }, { type: "toast", players: "all", text: "The drawbridge rises!", kind: "warning" }],
          },
          {
            id: "proxLower",
            on: { type: "proximity", subject: { tag: raiseTag }, radius: r + 5, edge: "leave" },
            if: { type: "compare", op: "==", a: { var: "autoRaised" }, b: true },
            do: [{ type: "setVar", var: "autoRaised", value: false }, { type: "emit", signal: "open", target: "self" }],
          },
        );
      }
      attach(bridge, "drawbridge", { ...base, name: raiseTag ? "drawbridge-proximity" : "drawbridge", vars, rules }, {
        axis: [1, 0, 0],
        openDeg: 0,
        closedDeg: num(params, "closedDeg", -82),
        durationS: num(params, "durationS", 2.5),
        state: "open",
      });
      break;
    }
    case "patrolCircle": {
      const e = str(params, "entity", "");
      if (!need(state, e, "entity", ds)) break;
      const centre = Array.isArray(params.centre) ? (params.centre as [number, number, number]) : null;
      attach(
        e,
        "patrol",
        doc("patrol-circle", {
          params: [
            { name: "radius", type: "number", default: num(params, "radius", 20), min: 1, max: 500 },
            { name: "altitude", type: "number", default: num(params, "altitude", 12), min: 0, max: 200 },
            { name: "speed", type: "number", default: num(params, "speed", 8), min: 0, max: 40 },
          ],
          rules: [{ on: { type: "start" }, do: [{ type: "npcOrbit", target: "self", centre: centre ?? "self", radius: { param: "radius" }, altitude: { param: "altitude" }, speed: { param: "speed" } }] }],
        }),
      );
      x.notes.push("orbit centre = the entity's position when the behaviour starts unless `centre` is given");
      break;
    }
    case "friendlyMount": {
      const e = str(params, "entity", "");
      if (!need(state, e, "entity", ds)) break;
      const kind = str(params, "kind", "dragon");
      const model = kind === "horse" ? "horse" : kind === "kart" ? "kart" : "dragon";
      const seat = Object.keys(getEntity(state, e)?.anchors ?? {}).includes("saddle") ? "saddle" : "seat";
      const start: Action[] = [{ type: "makeMountable", target: "self", model, seat }, { type: "disposition", target: "self", hostile: false }, { type: "npcReact", target: "self", radius: 6, reaction: "face" }];
      const pr = num(params, "patrolRadius", 0);
      if (pr > 0) start.push({ type: "npcOrbit", target: "self", centre: "self", radius: pr, altitude: num(params, "altitude", 12), speed: 8 });
      attach(e, "mount", doc(`friendly-${model}`, { rules: [{ on: { type: "start" }, do: start }, toggleRide, { on: { type: "mounted" }, do: [{ type: "toast", players: "event", text: model === "dragon" ? "Fly with WASD, Space / Shift for altitude. Interact to dismount." : "Ride with WASD. Interact to get off.", kind: "info" }] }] }));
      break;
    }
    case "grantFlight": {
      const e = str(params, "entity", "");
      if (!need(state, e, "entity", ds)) break;
      const dur = num(params, "durationS", 0);
      const grant: Action[] = [{ type: "setVar", var: "flying", value: true }, { type: "allowFlight", players: "all", allowed: true }, { type: "toast", players: "all", text: "Everyone can fly!", kind: "success" }, { type: "sound", name: "magic" }];
      if (dur > 0) grant.push({ type: "startTimer", name: "revoke", seconds: dur });
      const revoke: Action[] = [{ type: "setVar", var: "flying", value: false }, { type: "allowFlight", players: "all", allowed: null }, { type: "toast", players: "all", text: "Flight is over.", kind: "info" }];
      attach(
        e,
        "flight",
        doc("grant-flight", {
          vars: [{ name: "flying", scope: "world", type: "boolean", default: false, public: true }],
          timers: ["revoke"],
          rules: [
            { on: { type: "interact" }, cooldownSec: 0.5, do: [{ type: "if", cond: { type: "compare", op: "==", a: { var: "flying" }, b: true }, then: revoke, else: grant }] },
            { on: { type: "timer", name: "revoke" }, do: revoke },
            { on: { type: "playerJoin" }, if: { type: "compare", op: "==", a: { var: "flying" }, b: true }, do: [{ type: "allowFlight", players: "event", allowed: true }] },
          ],
        }),
      );
      break;
    }
    case "treasureHunt": {
      let chests = ids(params, "chests");
      if (!chests.length) chests = tagged(state, str(params, "chestTag", "treasure-chest")).filter((c) => getEntity(state, c)?.parent === null || !getEntity(state, getEntity(state, c)?.parent as string)?.tags.includes("treasure-chest"));
      if (!chests.length) ds.push(diag("unknownTag", "chests", "no chests found"));
      for (const c of chests) need(state, c, "chests", ds);
      if (ds.length) break;
      const coins = num(params, "coins", 100);
      const win = num(params, "winCount", 5);
      const policy = str(params, "policy", "personal") === "contested" ? "contested" : "personal";
      const prox = bool(params, "proximity", false);
      const open: Action[] = [
        { type: "claim", target: "self", item: "coin", amount: coins, policy, replace: bool(params, "replace", false) },
        { type: "emit", signal: "open", target: "self" },
        { type: "animate", target: "self", clip: "open" },
        { type: "sound", name: "chest-open", at: "self" },
        { type: "toast", players: "event", text: `+${coins} coins!`, kind: "success" },
      ];
      const d = doc(prox ? "treasure-chest-proximity" : "treasure-chest", {
        rules: [prox ? { id: "open", on: { type: "proximity", subject: "player", radius: num(params, "radius", 2.5), edge: "enter" }, when: "round", do: open } : { id: "open", on: { type: "interact" }, do: open }],
      });
      for (const c of chests) attach(c, "chest", d);
      x.rules = {
        mode: "treasureHunt",
        collectibles: policy,
        "scoring.perCollectible": coins,
        winCondition: { kind: "firstToScore", score: coins * win },
        roundDurationSec: params.durationSec === null ? null : num(params, "durationSec", 300),
      };
      break;
    }
    case "frozenLake": {
      const e = str(params, "entity", "");
      if (!need(state, e, "entity", ds)) break;
      const snow = num(params, "snow", 0.8);
      const freeze: Action[] = [{ type: "setVar", var: "frozen", value: true }, { type: "setWeather", kind: "snow", intensity: snow }, { type: "setLakeFrozen", frozen: true }, { type: "toast", players: "all", text: "The lake froze over. Careful, it's slippery!", kind: "info" }];
      const thaw: Action[] = [{ type: "setVar", var: "frozen", value: false }, { type: "setLakeFrozen", frozen: false }, { type: "setWeather", kind: "clear", intensity: 0 }, { type: "toast", players: "all", text: "The ice melts.", kind: "warning" }];
      const rules: Rule[] = [{ on: { type: "start" }, do: freeze }];
      if (bool(params, "thawOnInteract", true)) rules.push({ on: { type: "interact" }, cooldownSec: 1, do: [{ type: "if", cond: { type: "compare", op: "==", a: { var: "frozen" }, b: true }, then: thaw, else: freeze }] });
      rules.push({ on: { type: "signal", name: "thaw" }, do: thaw }, { on: { type: "signal", name: "freeze" }, do: freeze });
      attach(e, "frozenLake", doc("frozen-lake", { vars: [{ name: "frozen", scope: "world", type: "boolean", default: false, public: true }], rules }));
      if (bool(params, "commit", false)) x.environment = { weather: { kind: "snow", intensity: snow }, lakeFrozen: true };
      x.notes.push("snow + ice are a transient overlay (thaw relocates anyone on the ice to safe ground); commit:true also persists them");
      break;
    }
    case "race": {
      const track = str(params, "track", "");
      if (!need(state, track, "track", ds)) break;
      const laps = num(params, "laps", 3);
      const vehicle = str(params, "vehicle", "kart");
      const grid = partWithTag(state, track, "grid") ?? partWithTag(state, track, "start") ?? track;
      const sp: Action = { type: "makeSpawnPoint", target: "self", anchor: "start" };
      if (vehicle !== "none") (sp as Extract<Action, { type: "makeSpawnPoint" }>).vehicle = vehicle;
      attach(grid, "startGrid", doc("race-grid", { rules: [{ on: { type: "start" }, do: [sp] }] }));
      if (bool(params, "powerUps", true)) {
        const cps = subtreeWithTag(state, track, "checkpoint"); // procgen nests gates under the surface
        const kinds = ["boost", "slick", "shield"] as const;
        cps.forEach((c, i) => {
          const eff = kinds[i % 3] as (typeof kinds)[number];
          attach(
            c,
            "powerUp",
            doc(`power-up-${eff}`, {
              rules: [{ on: { type: "triggerEnter" }, when: "round", cooldownSec: 2, do: [{ type: "effect", players: "event", effect: eff, seconds: eff === "shield" ? 6 : 3 }, { type: "sound", name: `power-${eff}`, at: "player" }] }],
            }),
          );
        });
      }
      x.rules = { mode: "race", laps, winCondition: { kind: "firstToFinish" }, roundDurationSec: num(params, "durationSec", 600), "scoring.perCheckpoint": 1, flightAllowed: false };
      x.notes.push("checkpoints use the track's built-in checkpoint hooks (ordered, server-validated); players start in karts on the grid");
      break;
    }
    case "obstacleCourse": {
      const cps = ids(params, "checkpoints");
      const finish = str(params, "finish", "");
      for (const c of cps) need(state, c, "checkpoints", ds);
      if (!need(state, finish, "finish", ds)) break;
      if (ds.length) break;
      cps.forEach((c, i) =>
        attach(c, "checkpoint", doc("course-checkpoint", { rules: [{ on: { type: "start" }, do: [{ type: "makeCheckpoint", target: "self", index: i + 1 }] } ] })),
      );
      attach(finish, "checkpoint", doc("course-finish", { rules: [{ on: { type: "start" }, do: [{ type: "makeCheckpoint", target: "self", index: cps.length + 1, finish: true }] }, { on: { type: "finish" }, do: [{ type: "toast", players: "event", text: "Finished!", kind: "success" }] }] }));
      const start = str(params, "start", "");
      if (start && getEntity(state, start)) attach(start, "spawnPoint", doc("course-start", { rules: [{ on: { type: "start" }, do: [{ type: "makeSpawnPoint", target: "self" }] }] }));
      const hazardTag = str(params, "hazardTag", "hazard");
      for (const h of tagged(state, hazardTag)) attach(h, "hazard", doc("hazard", { rules: [{ on: { type: "collision" }, when: "round", cooldownSec: 1, do: [{ type: "respawn", players: "event" }, { type: "toast", players: "event", text: "Ouch! Back to your checkpoint.", kind: "warning" }] }] }));
      x.rules = { mode: "obstacleCourse", laps: 1, winCondition: { kind: "firstToFinish" }, roundDurationSec: num(params, "durationSec", 600), "scoring.perCheckpoint": 1 };
      x.notes.push("falling (kill plane) or touching a hazard respawns at the last validated checkpoint; finish time = finish event timeMs");
      break;
    }
    case "farm": {
      let plots = ids(params, "plots");
      if (!plots.length) plots = tagged(state, str(params, "plotTag", "crop"));
      if (!plots.length) ds.push(diag("unknownTag", "plots", "no plots found"));
      if (ds.length) break;
      for (const p of plots) attach(p, "crop", builtinDoc("crop"), { growS: num(params, "growS", 20), points: num(params, "points", 10), stage: 0 });
      x.rules = { mode: "farm", winCondition: { kind: "mostPointsAtTime" }, roundDurationSec: num(params, "durationSec", 180) };
      break;
    }
    case "amusementRide": {
      const ride = str(params, "ride", "");
      if (!need(state, ride, "ride", ds)) break;
      const e = getEntity(state, ride);
      const seats = Object.keys(e?.anchors ?? {}).filter((a) => /^seat\d+$/.test(a)).length || 1;
      const periodS = num(params, "periodS", 12);
      attach(ride, "ride", builtinDoc("ride"), { seats, periodS });
      const mover = partWithTag(state, ride, "spinning") ?? partWithTag(state, ride, "platform") ?? partWithTag(state, ride, "wheel");
      if (mover && mover !== ride) {
        const axis: [number, number, number] = getEntity(state, mover)?.tags.includes("wheel") ? [0, 0, 1] : [0, 1, 0];
        attach(mover, "spin", builtinDoc("spin"), { axis, periodS });
      }
      x.notes.push("riders are carried by the moving part's seat anchors; interact or jump to alight (safe spot search)");
      break;
    }
    case "npcQuest": {
      const npc = str(params, "npc", "");
      if (!need(state, npc, "npc", ds)) break;
      const item = str(params, "item", "key");
      const reward = num(params, "reward", 50);
      attach(
        npc,
        "quest",
        doc("npc-quest", {
          vars: [{ name: "questDone", scope: "player", type: "boolean", default: false, public: true }],
          rules: [
            { on: { type: "start" }, do: [{ type: "npcReact", target: "self", radius: 5, reaction: "face" }] },
            {
              on: { type: "interact" },
              cooldownSec: 0.5,
              do: [
                {
                  type: "if",
                  cond: { type: "compare", op: "==", a: { var: "questDone" }, b: true },
                  then: [{ type: "toast", players: "event", text: "Thanks again, friend!", kind: "info" }],
                  else: [
                    {
                      type: "if",
                      cond: { type: "hasItem", item },
                      then: [
                        { type: "takeItem", players: "event", item },
                        { type: "setVar", var: "questDone", value: true },
                        { type: "addScore", players: "event", amount: reward },
                        { type: "giveItem", players: "event", item: "coin", count: reward },
                        { type: "toast", players: "event", text: str(params, "thanks", "You found it! Here's your reward."), kind: "success" },
                        { type: "objective", players: "event", text: "" },
                        { type: "sound", name: "quest-complete", at: "player" },
                      ],
                      else: [
                        { type: "toast", players: "event", text: str(params, "ask", `Could you bring me my ${item}?`), kind: "info" },
                        { type: "objective", players: "event", text: `Find the ${item} and bring it back` },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );
      const itemEntity = str(params, "itemEntity", "");
      if (itemEntity && getEntity(state, itemEntity)) attach(itemEntity, "pickup", builtinDoc("pickup"), { item, amount: 1 });
      x.rules = { mode: "quest" };
      break;
    }
    case "teamCapture": {
      const zone = str(params, "zone", "");
      if (!need(state, zone, "zone", ds)) break;
      const teams = Array.isArray(params.teams) ? (params.teams as { id: string; name: string; colour: string }[]) : [{ id: "red", name: "Red", colour: "#E5484D" }, { id: "blue", name: "Blue", colour: "#3E63DD" }];
      const [a, b] = [teams[0]?.id ?? "red", teams[1]?.id ?? "blue"];
      const assign: Action = { type: "if", cond: { type: "compare", op: "<=", a: { count: { players: { team: a } } }, b: { count: { players: { team: b } } } }, then: [{ type: "assignTeam", players: "event", team: a }], else: [{ type: "assignTeam", players: "event", team: b }] };
      attach(
        zone,
        "capture",
        doc("team-capture", {
          params: [{ name: "radius", type: "number", default: num(params, "radius", 6), min: 1, max: 100 }],
          rules: [
            { on: { type: "playerJoin" }, do: [assign] },
            { on: { type: "phase", phase: "countdown" }, do: [{ type: "forEach", players: "all", do: [assign] }] },
            { on: { type: "every", seconds: 1 }, when: "round", do: [{ type: "addScore", players: { within: num(params, "radius", 6) }, amount: 1 }] },
          ],
        }),
      );
      x.rules = { mode: "custom", teams, winCondition: { kind: "firstToScore", score: num(params, "target", 100) }, roundDurationSec: 300 };
      break;
    }
  }
  if (ds.length) return { ok: false, diagnostics: ds };
  return { ok: true, expansion: x };
}

/** Behaviour documents of an expansion as storable assets (`behaviour` blobs). */
export function expansionAssets(x: TemplateExpansion): { ref: string; bytes: Uint8Array; doc: BehaviourDoc }[] {
  const seen = new Map<string, { ref: string; bytes: Uint8Array; doc: BehaviourDoc }>();
  for (const b of x.behaviours) {
    const bytes = utf8Encode(canonicalJson(b.doc));
    const ref = `sha256:${sha256Hex(bytes)}`;
    if (!seen.has(ref)) seen.set(ref, { ref, bytes, doc: b.doc });
  }
  return [...seen.values()];
}

/** Protocol changes applying an expansion: detach existing instances with the same key, attach, set rules / environment. */
export function expansionChanges(x: TemplateExpansion, state: WorldState): Change[] {
  const changes: Change[] = [];
  for (const b of x.behaviours) {
    const e = getEntity(state, b.entityId);
    if (e?.behaviours.some((i) => i.key === b.key)) changes.push({ op: "behaviour.detach", id: b.entityId, key: b.key } as Change);
    changes.push({ op: "behaviour.attach", id: b.entityId, behaviour: { key: b.key, ref: contentHashOfJson(b.doc), params: b.params as Record<string, never>, enabled: true } } as Change);
  }
  for (const [field, value] of Object.entries(x.rules)) changes.push({ op: "rules.set", field, value } as Change);
  for (const [field, value] of Object.entries(x.environment)) changes.push({ op: "env.set", field, value } as Change);
  return changes;
}

/**
 * Apply an expansion directly to a state copy (headless tests / simulate tool; the server applies
 * {@link expansionChanges} through proposals instead).
 */
export function applyExpansion(state: WorldState, x: TemplateExpansion): WorldState {
  const entities = { ...state.entities };
  for (const b of x.behaviours) {
    const e = entities[b.entityId];
    if (!e) continue;
    const inst = { key: b.key, ref: contentHashOfJson(b.doc), params: b.params as Record<string, never>, enabled: true };
    entities[b.entityId] = { ...e, behaviours: [...e.behaviours.filter((i) => i.key !== b.key), inst], version: e.version + 1, fieldVersions: { ...e.fieldVersions, behaviours: e.fieldVersions.behaviours + 1 } };
  }
  let rules = { ...state.rules } as GameRules & Record<string, unknown>;
  for (const [field, value] of Object.entries(x.rules)) {
    const parts = field.split(".");
    if (parts.length === 1) rules = { ...rules, [field]: value };
    else {
      const [a, k] = parts as [string, string];
      rules = { ...rules, [a]: { ...(rules[a] as object), [k]: value } };
    }
  }
  const environment = { ...state.environment, ...x.environment } as Environment;
  return { ...state, entities, rules: rules as GameRules, environment, revision: state.revision + 1 };
}

export { prefabChildId };
