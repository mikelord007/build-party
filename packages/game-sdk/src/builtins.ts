/**
 * Built-in behaviour hooks written by procgen prefabs (`{ schemaVersion: 1, kind: "behaviour",
 * builtin: <name> }`, referenced by content hash) implemented as ordinary SDK documents, so
 * generated castles, tracks, rides, farms and pickups work without any custom graph.
 */
import { contentHashOfJson, type ContentHashString } from "./hash.js";
import { type BehaviourDoc, SDK_VERSION, type ParamDecl, type Pred, type Rule, type VarDecl } from "./schema.js";

export const BUILTIN_NAMES = [
  "drawbridge",
  "hinge",
  "spin",
  "swing",
  "mover",
  "bob",
  "checkpoint",
  "startGrid",
  "respawn",
  "spawnPoint",
  "pickup",
  "chest",
  "mount",
  "vehicle",
  "crop",
  "ride",
  "light",
  "interact",
] as const;
export type BuiltinName = (typeof BUILTIN_NAMES)[number];

/** The procgen descriptor document of a built-in hook. */
export function builtinDescriptor(name: BuiltinName): { schemaVersion: 1; kind: "behaviour"; builtin: BuiltinName } {
  return { schemaVersion: 1, kind: "behaviour", builtin: name };
}

/** Content hash procgen writes into `BehaviourInstance.ref` for a built-in hook. */
export function builtinRef(name: BuiltinName): ContentHashString {
  return contentHashOfJson(builtinDescriptor(name));
}

export function doc(name: string, o: { description?: string; params?: ParamDecl[]; vars?: VarDecl[]; timers?: string[]; rules: Rule[] }): BehaviourDoc {
  const d: BehaviourDoc = { schemaVersion: 1, sdkVersion: SDK_VERSION, kind: "behaviour", name, params: o.params ?? [], vars: o.vars ?? [], timers: o.timers ?? [], rules: o.rules };
  if (o.description !== undefined) d.description = o.description;
  return d;
}

const num = (name: string, def: number, min?: number, max?: number): ParamDecl => ({ name, type: "number", default: def, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
const vec = (name: string, def: [number, number, number]): ParamDecl => ({ name, type: "vec3", default: def });
const str = (name: string, def: string): ParamDecl => ({ name, type: "string", default: def });
const bool = (name: string, def: boolean): ParamDecl => ({ name, type: "boolean", default: def });

const NOOP: Rule[] = [{ on: { type: "start" }, do: [{ type: "stop" }] }];

/** Toggle between two hinge angles on interaction (also reacts to open / close / toggle signals). */
function drawbridgeDoc(): BehaviourDoc {
  const raise = [
    { type: "setVar" as const, var: "open", value: false },
    { type: "rotateTo" as const, target: "self" as const, axis: { param: "axis" }, degrees: { param: "closedDeg" }, seconds: { param: "durationS" } },
    { type: "sound" as const, name: "bridge-raise" },
    { type: "animate" as const, target: "self" as const, clip: "bridge-raise" },
  ];
  const lower = [
    { type: "setVar" as const, var: "open", value: true },
    { type: "rotateTo" as const, target: "self" as const, axis: { param: "axis" }, degrees: { param: "openDeg" }, seconds: { param: "durationS" } },
    { type: "sound" as const, name: "bridge-lower" },
    { type: "animate" as const, target: "self" as const, clip: "bridge-lower" },
  ];
  return doc("drawbridge", {
    description: "Hinged bridge: interact to raise / lower; collision follows the deck.",
    params: [vec("axis", [1, 0, 0]), num("openDeg", 0, -180, 180), num("closedDeg", -82, -180, 180), num("durationS", 2.5, 0, 60), str("state", "open")],
    vars: [{ name: "open", scope: "entity", type: "boolean", default: true, public: true }],
    rules: [
      {
        id: "init",
        on: { type: "start" },
        do: [
          {
            type: "if",
            cond: { type: "compare", op: "==", a: { param: "state" }, b: "closed" },
            then: [{ type: "setVar", var: "open", value: false }, { type: "rotateTo", target: "self", axis: { param: "axis" }, degrees: { param: "closedDeg" }, seconds: 0 }],
            else: [{ type: "setVar", var: "open", value: true }],
          },
        ],
      },
      { id: "toggle", on: { type: "interact" }, cooldownSec: 0.5, do: [{ type: "if", cond: { type: "compare", op: "==", a: { var: "open" }, b: true }, then: raise, else: lower }] },
      { id: "raise", on: { type: "signal", name: "close" }, do: raise },
      { id: "lower", on: { type: "signal", name: "open" }, do: lower },
    ],
  });
}

function hingeDoc(): BehaviourDoc {
  return doc("hinge", {
    description: "Hinged part (lid, lever handle): swings between two angles on open / close / toggle signals.",
    params: [vec("axis", [1, 0, 0]), num("fromDeg", 0, -360, 360), num("toDeg", 90, -360, 360), num("durationS", 0.6, 0, 30)],
    vars: [{ name: "isOpen", scope: "entity", type: "boolean", default: false }],
    rules: [
      { on: { type: "signal", name: "open" }, do: [{ type: "setVar", var: "isOpen", value: true }, { type: "rotateTo", target: "self", axis: { param: "axis" }, degrees: { param: "toDeg" }, seconds: { param: "durationS" } }] },
      { on: { type: "signal", name: "close" }, do: [{ type: "setVar", var: "isOpen", value: false }, { type: "rotateTo", target: "self", axis: { param: "axis" }, degrees: { param: "fromDeg" }, seconds: { param: "durationS" } }] },
      {
        on: { type: "signal", name: "toggle" },
        do: [
          {
            type: "if",
            cond: { type: "compare", op: "==", a: { var: "isOpen" }, b: true },
            then: [{ type: "setVar", var: "isOpen", value: false }, { type: "rotateTo", target: "self", axis: { param: "axis" }, degrees: { param: "fromDeg" }, seconds: { param: "durationS" } }],
            else: [{ type: "setVar", var: "isOpen", value: true }, { type: "rotateTo", target: "self", axis: { param: "axis" }, degrees: { param: "toDeg" }, seconds: { param: "durationS" } }],
          },
        ],
      },
    ],
  });
}

function motionDoc(name: "spin" | "swing" | "mover"): BehaviourDoc {
  const params: ParamDecl[] = [vec("axis", name === "spin" ? [0, 1, 0] : [1, 0, 0]), num("periodS", 4, -3600, 3600), num("degrees", 45, -360, 360), vec("offset", [2, 0, 0]), num("knockback", 0, 0, 30)];
  const kind = name === "mover" ? "slide" : name;
  return doc(name, {
    description: `Continuous ${kind} motion; characters standing on it ride along${name === "spin" ? "" : ""}.`,
    params,
    rules: [
      { on: { type: "start" }, do: [{ type: "motion", target: "self", kind, axis: { param: "axis" }, period: { param: "periodS" }, degrees: { param: "degrees" }, offset: { param: "offset" } }] },
      {
        on: { type: "collision" },
        if: { type: "compare", op: ">", a: { param: "knockback" }, b: 0 },
        cooldownSec: 0.5,
        do: [{ type: "launch", players: "event", velocity: [8, 6, 0], away: true }, { type: "sound", name: "bonk", at: "player" }],
      },
    ],
  });
}

function checkpointDoc(): BehaviourDoc {
  return doc("checkpoint", {
    description: "Race / course checkpoint (validated in order by the server); index 0 with lap / finish = start-finish line.",
    params: [num("index", 0, 0, 255), num("total", 0, 0, 256), bool("lap", false), bool("finish", false)],
    rules: [
      {
        on: { type: "start" },
        do: [
          {
            type: "if",
            cond: { type: "or", any: [{ type: "compare", op: "==", a: { param: "lap" }, b: true }, { type: "compare", op: "==", a: { param: "finish" }, b: true }] },
            then: [{ type: "makeCheckpoint", target: "self", index: { param: "index" }, finish: true }],
            else: [{ type: "makeCheckpoint", target: "self", index: { param: "index" } }],
          },
        ],
      },
    ],
  });
}

function mountDoc(name: "mount" | "vehicle"): BehaviourDoc {
  const toggle: Rule = {
    id: "ride",
    on: { type: "interact" },
    cooldownSec: 0.3,
    do: [{ type: "if", cond: { type: "isRider" }, then: [{ type: "dismount", players: "event" }], else: [{ type: "mount", players: "event", target: "self" }] }],
  };
  if (name === "mount")
    return doc("mount", {
      description: "Rideable creature: interact to mount (one rider) / dismount; flyers steer in 3D.",
      params: [str("seat", "saddle"), bool("fly", false), bool("swim", false), num("speed", 9, 0, 60)],
      rules: [
        {
          on: { type: "start" },
          do: [
            {
              type: "if",
              cond: { type: "compare", op: "==", a: { param: "fly" }, b: true },
              then: [{ type: "makeMountable", target: "self", model: "dragon", seat: "saddle" }],
              else: [{ type: "if", cond: { type: "compare", op: "==", a: { param: "swim" }, b: true }, then: [{ type: "makeMountable", target: "self", model: "boat", seat: "saddle" }], else: [{ type: "makeMountable", target: "self", model: "horse", seat: "saddle" }] }],
            },
          ],
        },
        toggle,
      ],
    });
  // `kind` names a simulation vehicle preset (tractor, car, sports-car, truck, boat, plane...) that
  // tunes the model; unknown kinds drive like a kart. Aircraft use the flyer model (dragon physics),
  // boats float on water only, everything else is a ground vehicle.
  const kindIs = (k: string): Pred => ({ type: "compare", op: "==", a: { param: "kind" }, b: k });
  const flies: Pred = { type: "or", any: [kindIs("plane"), kindIs("helicopter")] };
  const preset = { param: "kind" };
  return doc("vehicle", {
    description: "Driveable vehicle: interact to drive / get out.",
    params: [str("kind", "kart"), str("seat", "seat")],
    rules: [
      {
        on: { type: "start" },
        do: [
          {
            type: "if",
            cond: kindIs("hover-kart"),
            then: [{ type: "makeMountable", target: "self", model: "hoverKart", seat: "seat" }],
            else: [
              {
                type: "if",
                cond: kindIs("boat"),
                then: [{ type: "makeMountable", target: "self", model: "boat", seat: "seat", preset }],
                else: [{ type: "if", cond: flies, then: [{ type: "makeMountable", target: "self", model: "dragon", seat: "seat", preset }], else: [{ type: "makeMountable", target: "self", model: "kart", seat: "seat", preset }] }],
              },
            ],
          },
        ],
      },
      toggle,
      {
        on: { type: "mounted" },
        do: [
          {
            type: "if",
            cond: flies,
            then: [{ type: "toast", players: "event", text: "Fly with W / S for speed and A / D to turn, Space / Shift to climb or dive. Press E to get off.", kind: "info" }],
            else: [
              {
                type: "if",
                cond: kindIs("boat"),
                then: [{ type: "toast", players: "event", text: "Sail with W / S and A / D (boats only move on water). Press E to get off.", kind: "info" }],
                else: [{ type: "toast", players: "event", text: "Drive with W to go, S to brake or reverse, A / D to steer, Shift to boost. Press E to get out.", kind: "info" }],
              },
            ],
          },
        ],
      },
    ],
  });
}

function cropDoc(): BehaviourDoc {
  return doc("crop", {
    description: "Farm plot: interact to plant; grows on a timer; interact when ripe to harvest (+score, +item).",
    params: [str("crop", "carrot"), num("stage", 0, 0, 16), num("stages", 4, 2, 16), num("growS", 60, 0.1, 3600), num("points", 10, 0, 1000)],
    vars: [{ name: "stage", scope: "entity", type: "number", default: 0, min: 0, max: 16, public: true }],
    timers: ["grow"],
    rules: [
      { on: { type: "start" }, do: [{ type: "setVar", var: "stage", value: { param: "stage" } }] },
      {
        id: "tend",
        on: { type: "interact" },
        cooldownSec: 0.3,
        do: [
          {
            type: "if",
            cond: { type: "compare", op: "==", a: { var: "stage" }, b: 0 },
            then: [
              { type: "setVar", var: "stage", value: 1 },
              { type: "animate", target: "self", clip: "plant" },
              { type: "sound", name: "plant" },
              { type: "startTimer", name: "grow", seconds: { param: "growS" } },
              { type: "toast", players: "event", text: "Planted! Come back when it is ripe.", kind: "info" },
            ],
            else: [
              {
                type: "if",
                cond: { type: "compare", op: ">=", a: { var: "stage" }, b: { op: "-", a: { param: "stages" }, b: 1 } },
                then: [
                  { type: "setVar", var: "stage", value: 0 },
                  { type: "giveItem", players: "event", item: { param: "crop" } },
                  { type: "addScore", players: "event", amount: { param: "points" } },
                  { type: "animate", target: "self", clip: "harvest" },
                  { type: "sound", name: "harvest" },
                  { type: "toast", players: "event", text: "Harvested!", kind: "success" },
                ],
                else: [{ type: "toast", players: "event", text: "Still growing...", kind: "info" }],
              },
            ],
          },
        ],
      },
      {
        id: "grow",
        on: { type: "timer", name: "grow" },
        do: [
          { type: "setVar", var: "stage", add: 1 },
          { type: "animate", target: "self", clip: "grow" },
          { type: "if", cond: { type: "compare", op: "<", a: { var: "stage" }, b: { op: "-", a: { param: "stages" }, b: 1 } }, then: [{ type: "startTimer", name: "grow", seconds: { param: "growS" } }] },
        ],
      },
    ],
  });
}

function rideDoc(): BehaviourDoc {
  return doc("ride", {
    description: "Amusement ride: interact to board a free seat (carried by the moving part), interact / jump to alight safely.",
    params: [num("seats", 4, 1, 16), num("periodS", 12, 1, 600)],
    rules: [
      { on: { type: "start" }, do: [{ type: "makeMountable", target: "self", model: "seat", seat: "seat", seats: { param: "seats" } }] },
      { on: { type: "interact" }, cooldownSec: 0.3, do: [{ type: "if", cond: { type: "isRider" }, then: [{ type: "dismount", players: "event" }], else: [{ type: "mount", players: "event", target: "self" }] }] },
    ],
  });
}

function interactDoc(): BehaviourDoc {
  return doc("interact", {
    description: "Generic interactable (talk, read, open, pull, ring, bounce...): plays a cue and toggles hinged parts.",
    params: [str("verb", "use"), bool("toggles", false), num("impulse", 0, 0, 30)],
    rules: [
      { on: { type: "interact" }, cooldownSec: 0.3, do: [{ type: "animate", target: "self", clip: "interact" }, { type: "emit", signal: "toggle", target: "self" }] },
      {
        on: { type: "triggerEnter" },
        if: { type: "compare", op: ">", a: { param: "impulse" }, b: 0 },
        do: [{ type: "launch", players: "event", velocity: [0, 14, 0] }, { type: "sound", name: "boing", at: "player" }],
      },
      {
        on: { type: "collision" },
        if: { type: "compare", op: ">", a: { param: "impulse" }, b: 0 },
        cooldownSec: 0.4,
        do: [{ type: "launch", players: "event", velocity: [0, 14, 0] }, { type: "sound", name: "boing", at: "player" }],
      },
    ],
  });
}

let built: Map<ContentHashString, { name: BuiltinName; doc: BehaviourDoc }> | null = null;

/** SDK document implementing a built-in hook. */
export function builtinDoc(name: BuiltinName): BehaviourDoc {
  switch (name) {
    case "drawbridge":
      return drawbridgeDoc();
    case "hinge":
      return hingeDoc();
    case "spin":
    case "swing":
    case "mover":
      return motionDoc(name);
    case "bob":
    case "light":
      return doc(name, { description: "Visual only (client-side animation / light); no gameplay.", rules: NOOP });
    case "checkpoint":
      return checkpointDoc();
    case "startGrid":
      return doc("startGrid", { description: "Race start grid: slots from start1..N anchors.", params: [num("slots", 8, 1, 64)], rules: [{ on: { type: "start" }, do: [{ type: "makeSpawnPoint", target: "self", anchor: "start" }] }] });
    case "spawnPoint":
      return doc("spawnPoint", { description: "Round spawn pad: slots from spawn1..N anchors.", params: [num("slots", 4, 1, 64)], rules: [{ on: { type: "start" }, do: [{ type: "makeSpawnPoint", target: "self", anchor: "spawn" }] }] });
    case "respawn":
      return doc("respawn", {
        description: "Respawn pad: touching it sets your respawn point.",
        rules: [
          { on: { type: "triggerEnter" }, do: [{ type: "makeRespawnPoint", target: "self" }, { type: "toast", players: "event", text: "Respawn point set", kind: "info" }] },
          { on: { type: "collision" }, cooldownSec: 1, do: [{ type: "makeRespawnPoint", target: "self" }] },
        ],
      });
    case "pickup":
      return doc("pickup", {
        description: "Collectible: touch to collect (personal or contested per rules; once per player per round).",
        params: [str("item", "coin"), num("amount", 1, 0, 10000)],
        rules: [{ on: { type: "triggerEnter" }, do: [{ type: "claim", target: "self", item: { param: "item" }, amount: { param: "amount" } }, { type: "sound", name: "pickup", at: "self" }] }],
      });
    case "chest":
      return doc("chest", {
        description: "Treasure chest: interact to open (lid swings, sound) and claim its coins once per player per round.",
        params: [str("opensWith", "interact"), str("lid", "lid"), num("coins", 100, 0, 100000)],
        rules: [
          {
            id: "open",
            on: { type: "interact" },
            do: [
              { type: "claim", target: "self", item: "coin", amount: { param: "coins" } },
              { type: "emit", signal: "open", target: "self" },
              { type: "animate", target: "self", clip: "open" },
              { type: "sound", name: "chest-open", at: "self" },
            ],
          },
        ],
      });
    case "mount":
    case "vehicle":
      return mountDoc(name);
    case "crop":
      return cropDoc();
    case "ride":
      return rideDoc();
    case "interact":
      return interactDoc();
  }
}

/** Map of built-in hook refs (procgen descriptor hashes) to their SDK documents. */
export function builtinTable(): Map<ContentHashString, { name: BuiltinName; doc: BehaviourDoc }> {
  if (!built) {
    built = new Map();
    for (const n of BUILTIN_NAMES) built.set(builtinRef(n), { name: n, doc: builtinDoc(n) });
  }
  return built;
}
