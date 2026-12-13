/**
 * Plain readers for the gameplay parts of the Colyseus room state (`dynamic`, `round`,
 * `environment`). The SDK rebuilds schema instances by reflection; everything here copies the
 * documented wire fields (apps/server/src/rooms/schema.ts) into plain objects so the rest of the
 * play layer never touches schema instances.
 */
import type { Vec3 } from "../engine/sources";

export type Quat = [number, number, number, number];

/** One `DynamicObjectState` row. */
export interface DynRow {
  id: string;
  kind: string;
  position: Vec3;
  rotation: Quat;
  velocity: Vec3;
  anim: string;
  /** Rider's session id ("" = none). */
  riderId: string;
  riderUserId: string;
  flags: number;
  teleports: number;
  /** `prefab|paramsJson` for round-spawned objects, "" for authored ones. */
  prefab: string;
}

/** DYNAMIC_FLAGS (@buildparty/simulation), repeated so this module stays dependency-free. */
export const DYN = { hidden: 1, ridden: 2, airborne: 4, grounded: 8, hostile: 16, noCollide: 32 } as const;

export interface ScoreView {
  id: string;
  kind: "user" | "team";
  score: number;
  /** 1-based, deterministic tie-breaks on the server (0 = unranked). */
  rank: number;
  lap: number;
  checkpoint: number;
  finishedMs: number;
}

export type Stage = "lobby" | "countdown" | "active" | "results";

export interface RoundView {
  roundId: string;
  phase: string;
  mode: string;
  remainingMs: number;
  stage: Stage;
  /** Epoch ms the active stage starts (countdown end), 0 = n/a. */
  startsAt: number;
  winner: string;
  hostLocked: boolean;
  queuedChanges: number;
  scores: ScoreView[];
}

export interface EnvView {
  timeOfDay: number;
  weather: string;
  weatherIntensity: number;
  waterLevel: number;
  lakeFrozen: boolean;
  flightAllowed: boolean;
  mode: string;
}

export const EMPTY_ROUND: RoundView = { roundId: "", phase: "idle", mode: "", remainingMs: -1, stage: "lobby", startsAt: 0, winner: "", hostLocked: false, queuedChanges: 0, scores: [] };

type Rec = Record<string, unknown>;
type MapLike = { forEach(fn: (v: unknown, k: string) => void): void };

const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function isMap(v: unknown): v is MapLike {
  return !!v && typeof (v as MapLike).forEach === "function";
}

export function dynRowOf(o: Rec, key: string): DynRow {
  const qw = num(o["qw"], 1);
  return {
    id: str(o["id"]) || key,
    kind: str(o["kind"]),
    position: [num(o["x"]), num(o["y"]), num(o["z"])],
    rotation: [num(o["qx"]), num(o["qy"]), num(o["qz"]), qw],
    velocity: [num(o["vx"]), num(o["vy"]), num(o["vz"])],
    anim: str(o["anim"]),
    riderId: str(o["riderId"]),
    riderUserId: str(o["riderUserId"]),
    flags: num(o["flags"]),
    teleports: num(o["teleports"]),
    prefab: str(o["prefab"]),
  };
}

/** All dynamic objects in the room state, by id. */
export function readDynamic(state: unknown): Map<string, DynRow> {
  const out = new Map<string, DynRow>();
  const d = (state as Rec | undefined)?.["dynamic"];
  if (!isMap(d)) return out;
  d.forEach((v, k) => {
    if (v && typeof v === "object") {
      const r = dynRowOf(v as Rec, k);
      out.set(r.id, r);
    }
  });
  return out;
}

const STAGES: readonly Stage[] = ["lobby", "countdown", "active", "results"];

export function readRound(state: unknown): RoundView {
  const r = (state as Rec | undefined)?.["round"] as Rec | undefined;
  if (!r || typeof r !== "object") return EMPTY_ROUND;
  const scores: ScoreView[] = [];
  const sm = r["scores"];
  if (isMap(sm))
    sm.forEach((v, k) => {
      const s = v as Rec;
      scores.push({
        id: str(s["id"]) || k,
        kind: s["kind"] === "team" ? "team" : "user",
        score: num(s["score"]),
        rank: num(s["rank"]),
        lap: num(s["lap"]),
        checkpoint: num(s["checkpoint"], -1),
        finishedMs: num(s["finishedMs"], -1),
      });
    });
  const stage = str(r["stage"]) as Stage;
  return {
    roundId: str(r["roundId"]),
    phase: str(r["phase"]) || "idle",
    mode: str(r["mode"]),
    remainingMs: num(r["remainingMs"], -1),
    stage: STAGES.includes(stage) ? stage : "lobby",
    startsAt: num(r["startsAt"]),
    winner: str(r["winner"]),
    hostLocked: r["hostLocked"] === true,
    queuedChanges: num(r["queuedChanges"]),
    scores,
  };
}

export function readEnv(state: unknown): EnvView | null {
  const e = (state as Rec | undefined)?.["environment"] as Rec | undefined;
  if (!e || typeof e !== "object") return null;
  return {
    timeOfDay: num(e["timeOfDay"], 12),
    weather: str(e["weather"]) || "clear",
    weatherIntensity: num(e["weatherIntensity"]),
    waterLevel: num(e["waterLevel"]),
    lakeFrozen: e["lakeFrozen"] === true,
    flightAllowed: e["flightAllowed"] !== false,
    mode: str(e["mode"]),
  };
}

/** Same rows in the same order (cheap change detection for stores). */
export function sameRound(a: RoundView, b: RoundView): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
