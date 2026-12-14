/**
 * Drivable-vehicle presets: one table shared by the server (game-sdk session), the client's mount
 * prediction and the planner's "anything with wheels is drivable" rule, so all three agree on the
 * movement model, tuning, seat placement and the verb shown to players.
 *
 * Every preset reuses the existing mount models (`stepMount`): ground vehicles are `vehicle`
 * (kart physics), boats are a water-only `vehicle`, aircraft are the dragon's `flyer`. The body
 * drives along its local +Z (yaw 0 faces +Z), the same "front" composeShapes objects are modelled
 * towards.
 */
import { DRAGON_DEF, type FlyerDef, KART_DEF, type MountDef, type VehicleDef } from "./mounts.js";

export const VEHICLE_KINDS = [
  "kart",
  "car",
  "sports-car",
  "truck",
  "bus",
  "tractor",
  "tank",
  "train",
  "motorbike",
  "bicycle",
  "scooter",
  "snowmobile",
  "sled",
  "boat",
  "plane",
  "helicopter",
] as const;
export type VehicleKind = (typeof VEHICLE_KINDS)[number];

export type VehicleVerb = "drive" | "ride" | "sail" | "fly";

export interface VehiclePreset {
  kind: VehicleKind;
  /** Game-SDK mount model the preset runs under (`kart` = ground vehicle, `boat`, `dragon` = flyer). */
  model: "kart" | "boat" | "dragon";
  verb: VehicleVerb;
  def: MountDef;
  /** Seat (rider's feet) from the body's local bounds: fraction of the height, and of the length towards the back (+ = rear). */
  seat: { height: number; back: number };
}

const car = (o: Partial<VehicleDef>): VehicleDef => ({ ...KART_DEF, ...o });
const air = (o: Partial<FlyerDef>): FlyerDef => ({ ...DRAGON_DEF, ...o });

const P: Record<VehicleKind, Omit<VehiclePreset, "kind">> = {
  kart: { model: "kart", verb: "drive", def: KART_DEF, seat: { height: 0.4, back: 0.1 } },
  car: { model: "kart", verb: "drive", def: car({ radius: 0.95, maxSpeed: 14, boostSpeed: 19, accel: 9, maxTurnRateDeg: 110, grip: 10 }), seat: { height: 0.35, back: 0.05 } },
  "sports-car": { model: "kart", verb: "drive", def: car({ radius: 0.95, maxSpeed: 24, boostSpeed: 32, accel: 16, maxTurnRateDeg: 120, turnFalloffSpeed: 40, grip: 14 }), seat: { height: 0.3, back: 0.1 } },
  truck: { model: "kart", verb: "drive", def: car({ radius: 1.2, maxSpeed: 11, boostSpeed: 14, accel: 5, brakeDecel: 16, maxTurnRateDeg: 70, stepHeight: 0.35 }), seat: { height: 0.45, back: -0.25 } },
  bus: { model: "kart", verb: "drive", def: car({ radius: 1.3, maxSpeed: 10, boostSpeed: 13, accel: 4, brakeDecel: 14, maxTurnRateDeg: 55, stepHeight: 0.35 }), seat: { height: 0.4, back: -0.3 } },
  tractor: { model: "kart", verb: "drive", def: car({ radius: 1.0, maxSpeed: 6, boostSpeed: 8, reverseSpeed: 3, accel: 4, brakeDecel: 14, maxTurnRateDeg: 80, turnFullSpeed: 2, grip: 14, stepHeight: 0.45, maxSlopeDeg: 42 }), seat: { height: 0.45, back: 0.2 } },
  tank: { model: "kart", verb: "drive", def: car({ radius: 1.3, maxSpeed: 7, boostSpeed: 9, reverseSpeed: 4, accel: 3, brakeDecel: 14, maxTurnRateDeg: 60, turnFullSpeed: 1, grip: 16, stepHeight: 0.5, maxSlopeDeg: 45 }), seat: { height: 0.85, back: 0 } },
  train: { model: "kart", verb: "drive", def: car({ radius: 1.2, maxSpeed: 12, boostSpeed: 16, accel: 3, brakeDecel: 10, maxTurnRateDeg: 40, stepHeight: 0.35 }), seat: { height: 0.4, back: 0.25 } },
  motorbike: { model: "kart", verb: "ride", def: car({ radius: 0.5, maxSpeed: 20, boostSpeed: 27, accel: 14, maxTurnRateDeg: 150 }), seat: { height: 0.55, back: 0.1 } },
  bicycle: { model: "kart", verb: "ride", def: car({ radius: 0.45, maxSpeed: 8, boostSpeed: 11, reverseSpeed: 2, accel: 6, maxTurnRateDeg: 160, turnFullSpeed: 2 }), seat: { height: 0.6, back: 0.15 } },
  scooter: { model: "kart", verb: "ride", def: car({ radius: 0.45, maxSpeed: 9, boostSpeed: 12, reverseSpeed: 2, accel: 7, maxTurnRateDeg: 170, turnFullSpeed: 2 }), seat: { height: 0.3, back: 0.1 } },
  snowmobile: { model: "kart", verb: "ride", def: car({ radius: 0.8, maxSpeed: 15, boostSpeed: 20, accel: 10, maxTurnRateDeg: 110, grip: 6 }), seat: { height: 0.5, back: 0.15 } },
  sled: { model: "kart", verb: "ride", def: car({ radius: 0.7, maxSpeed: 9, boostSpeed: 12, reverseSpeed: 2, accel: 5, maxTurnRateDeg: 90, grip: 3, coastDecel: 1.5 }), seat: { height: 0.5, back: 0.1 } },
  boat: { model: "boat", verb: "sail", def: car({ radius: 0.9, maxSpeed: 10, boostSpeed: 14, reverseSpeed: 3, accel: 5, brakeDecel: 6, coastDecel: 2, maxTurnRateDeg: 70, turnFullSpeed: 2, grip: 3, water: true }), seat: { height: 0.35, back: 0.15 } },
  plane: { model: "dragon", verb: "fly", def: air({ radius: 1.2, minSpeed: 6, cruiseSpeed: 16, maxSpeed: 26, boostSpeed: 34, thrustAccel: 9, turnRateDeg: 60, maxBankDeg: 40, groundSpeed: 5, takeoffSpeed: 8 }), seat: { height: 0.45, back: 0.05 } },
  helicopter: { model: "dragon", verb: "fly", def: air({ radius: 1.3, minSpeed: 1, cruiseSpeed: 8, maxSpeed: 15, boostSpeed: 20, thrustAccel: 7, turnRateDeg: 90, maxPitchDeg: 25, maxBankDeg: 20, groundSpeed: 2, takeoffSpeed: 3 }), seat: { height: 0.35, back: -0.1 } },
};

/** Preset of a vehicle kind (the `vehicle` behaviour's `kind` param); null for unknown kinds. */
export function vehiclePreset(kind: string | null | undefined): VehiclePreset | null {
  if (!kind || !Object.prototype.hasOwnProperty.call(P, kind)) return null;
  return { kind: kind as VehicleKind, ...P[kind as VehicleKind] };
}

/**
 * Seat anchor (rider's feet, entity-local) for a vehicle from its local bounds: centred across,
 * a kind-dependent height and a little towards the back, never below the bottom of the body.
 */
export function vehicleSeat(kind: VehicleKind, bounds: { min: readonly number[]; max: readonly number[] }): [number, number, number] {
  const p = P[kind] ?? P.car;
  const [x0, y0, z0] = [bounds.min[0] ?? 0, bounds.min[1] ?? 0, bounds.min[2] ?? 0];
  const [x1, y1, z1] = [bounds.max[0] ?? 0, bounds.max[1] ?? 0, bounds.max[2] ?? 0];
  const h = Math.max(0.2, y1 - y0);
  const len = Math.max(0.2, z1 - z0);
  const r = (v: number) => Math.round(v * 100) / 100;
  // Feet at least 0.25 m above the bottom so the avatar never sits in the ground.
  return [r((x0 + x1) / 2), r(y0 + Math.max(0.25, h * p.seat.height)), r((z0 + z1) / 2 - len * p.seat.back)];
}

// ---------------------------------------------------------------------------------------------
// Vocabulary: which built things are vehicles (deterministic; used by the planner's rule)
// ---------------------------------------------------------------------------------------------

/** Phrase -> kind, most specific first (multi-word phrases before their last word). */
const VOCAB: ReadonlyArray<[RegExp, VehicleKind]> = [
  [/\b(sports? ?cars?|race ?cars?|racing cars?|super ?cars?|roadsters?|formula ?(one|1)|f1 cars?|hot ?rods?|muscle cars?|lamborghinis?|ferraris?|porsches?)\b/, "sports-car"],
  [/\b(go[- ]?karts?|karts?|golf ?carts?|quad ?bikes?|atvs?|bumper ?cars?|soap ?box(es)? ?(car|racer)s?)\b/, "kart"],
  [/\b(dirt ?bikes?|motor ?bikes?|motorcycles?|mopeds?|vespas?)\b/, "motorbike"],
  [/\b(snow ?mobiles?|skidoos?|ski-doos?)\b/, "snowmobile"],
  [/\b(jet ?skis?|boats?|ships?|canoes?|kayaks?|rafts?|yachts?|sail ?boats?|row ?boats?|speed ?boats?|ferr(y|ies)|gondolas?|dinghy|dinghies|pirate ships?|steam ?boats?|paddle ?boats?|submarines?)\b/, "boat"],
  [/\b(helicopters?|choppers?)\b/, "helicopter"],
  [/\b((air|aero)planes?|planes?|jets?|biplanes?|gliders?|jet ?fighters?|space ?ships?|rocket ?ships?|rockets?|ufos?|flying saucers?)\b/, "plane"],
  [/\b(fire ?(trucks?|engines?)|dump ?trucks?|monster ?trucks?|pick-?up ?trucks?|trucks?|lorr(y|ies)|tow ?trucks?|ice ?cream ?(trucks?|vans?)|cement ?mixers?|garbage ?trucks?)\b/, "truck"],
  [/\b(tractors?|combine ?harvesters?|combines?|harvesters?|bulldozers?|diggers?|excavators?|forklifts?|steam ?rollers?|road ?rollers?|lawn ?mowers?)\b/, "tractor"],
  [/\b(school ?bus(es)?|bus(es)?|coach(es)?|trams?|trolley ?bus(es)?|double[- ]?deckers?)\b/, "bus"],
  [/\b(train ?engines?|steam ?engines?|locomotives?|trains?)\b/, "train"],
  [/\b(tanks?|armou?red cars?)\b/, "tank"],
  [/\b(bicycles?|bikes?|bmx|tricycles?|trikes?|unicycles?|tandems?)\b/, "bicycle"],
  [/\b(scooters?|skate ?boards?|segways?|hoverboards?)\b/, "scooter"],
  [/\b(sleds?|sledges?|sleighs?|toboggans?|bobsleds?)\b/, "sled"],
  [/\b(cars?|automobiles?|autos?|sedans?|taxis?|cabs?|jeeps?|suvs?|vans?|minivans?|limos?|limousines?|convertibles?|buggy|buggies|dune ?buggy|police ?cars?|race ?cars?|hatchbacks?|camper ?vans?|campers?|rvs?|ambulances?)\b/, "car"],
];

/** A following word that turns the vehicle word into something else ("car park", "boat house", "train station"). */
const NOT_VEHICLE_AFTER = /^(stops?|stations?|sheds?|garages?|houses?|tracks?|washe?s?|parks?|parking|dealers?(hips?)?|depots?|docks?|yards?|ports?|hangars?|factor(y|ies)|shops?|signs?|tyres?|tires?|wheels?|seats?|lanes?|roads?|keys?|horns?|launch(ers?|pads?)|launch|engines?|parts?|toys?|tops?|trees?|crash|ride|rides)\b/;
/** A preceding word that does the same ("fish tank", "water tank", "think tank"). */
const NOT_VEHICLE_BEFORE = /\b(fish|water|oil|gas|fuel|septic|storage|think|petrol|propane|shark|toy box)\s*$/;
/** The head noun phrase ends at the first connector ("barn with a tractor", "garage for the car"). */
const CONNECTOR = /\b(with|for|next|near|beside|behind|by|and|in|inside|on|onto|at|of|under|carrying|pulling|towing|from|to|that|which|where)\b/;

/**
 * The vehicle kind a built object's name / prompt names, or null. Only the head phrase counts
 * ("red sports car with stripes" -> sports-car, "barn with a tractor" -> null), so the rule stays
 * deterministic and conservative.
 */
export function classifyVehicle(text: string | null | undefined): VehicleKind | null {
  if (!text) return null;
  let t = text.toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/^(please |can you |could you |i want |make me |build me |build |create |make |add |place |spawn |generate |model |a |an |the |some |my |our |big |small |little |giant |tiny )+/g, "");
  const cut = t.search(CONNECTOR);
  const head = (cut > 0 ? t.slice(0, cut) : t).trim();
  if (!head) return null;
  for (const [re, kind] of VOCAB) {
    const m = re.exec(head);
    if (!m) continue;
    const after = head.slice(m.index + m[0].length).trim();
    const before = head.slice(0, m.index);
    if (NOT_VEHICLE_AFTER.test(after) || NOT_VEHICLE_BEFORE.test(before)) continue;
    return kind;
  }
  return null;
}

/** Ground vehicles named by kind (used for wording only). */
export function vehicleVerb(kind: string | null | undefined): VehicleVerb {
  return vehiclePreset(kind)?.verb ?? "drive";
}
