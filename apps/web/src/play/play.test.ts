import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, type Entity, type GameRules, createWorldState } from "@buildparty/protocol";
import { headlineOf, isRanked, objectiveLine, objectiveOf, ordinal, progressOf, refusalCopy, sortScores, formatClock, formatRaceTime } from "./rules";
import { type Interactable, distToBox, pickTarget, promptFor } from "./interactables";
import { DYN, EMPTY_ROUND, mayControlRound, readDynamic, readEnv, readHostLock, readRound, rowAirborne, rowSpeed, withHostLock } from "./roomView";
import { bankedRotation, bodyRotation, quatYaw, yawOfQuat } from "./dynamics";
import { fromRow, lookKind } from "./mount";
import { DRAGON_DEF } from "@buildparty/simulation";
import type { ScoreView } from "./roomView";

const chest = (id: string, coins?: number) => ({ id, behaviours: [{ key: "chest", enabled: true, params: coins ? { coins } : {} }] }) as unknown as Entity;
const world = (rules: Partial<GameRules>, entities: Entity[] = []) => createWorldState({ worldId: "w", rules: { ...DEFAULT_RULES, ...rules }, entities });
const score = (id: string, over: Partial<ScoreView> = {}): ScoreView => ({ id, kind: "user", score: 0, rank: 0, lap: 0, checkpoint: -1, finishedMs: -1, ...over });

describe("objectives and rule copy", () => {
  it("treasure hunt: explicit goal, rule and sharing", () => {
    const s = world({ mode: "treasureHunt", winCondition: { kind: "firstToScore", score: 500 }, collectibles: "personal" }, [chest("a", 100), chest("b", 100)]);
    const o = objectiveOf(s);
    expect(o.goal).toBe("Open 5 chests");
    expect(o.rule).toBe("First to 5 wins");
    expect(objectiveLine(o)).toBe("Open 5 chests. First to 5 wins. Everyone has their own chests.");
    expect(progressOf(o, null, "treasureHunt")).toBe("0 / 5");
    expect(progressOf(o, score("u", { score: 300 }), "treasureHunt")).toBe("3 / 5");
    // Built-in chests without a coins param give the built-in default (100).
    expect(objectiveOf(world({ mode: "treasureHunt", winCondition: { kind: "firstToScore", score: 300 } }, [chest("a")])).goal).toBe("Open 3 chests");
  });

  it("race: laps progress and finished", () => {
    const o = objectiveOf(world({ mode: "race", laps: 3, winCondition: { kind: "firstToFinish" } }));
    expect(o.goal).toBe("Race 3 laps");
    expect(progressOf(o, score("u", { lap: 1 }), "race")).toBe("Lap 2 of 3");
    expect(progressOf(o, score("u", { lap: 3, finishedMs: 61_000 }), "race")).toBe("Finished");
    expect(isRanked(o)).toBe(true);
    // Rides / free play have no winner: no places shown.
    expect(isRanked(objectiveOf(world({ mode: "ride" })))).toBe(false);
  });

  it("ordinals, clocks and refusal copy", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
    expect(formatClock(61_000)).toBe("1:01");
    expect(formatRaceTime(83_400)).toBe("1:23.4");
    expect(refusalCopy("occupied", { riderName: "Priya" })).toBe("Priya is riding. Wait for a turn.");
    expect(refusalCopy("wrongOrder", { nextGate: 2 })).toContain("gate 2");
    expect(refusalCopy("somethingNew")).toBe("That didn't work. Try again.");
  });
});

describe("standings", () => {
  it("orders by server rank, unranked last, deterministic ties", () => {
    const rows = [score("c", { rank: 0, score: 9 }), score("b", { rank: 2, score: 3 }), score("a", { rank: 1, score: 3 }), score("d", { rank: 0, score: 9 })];
    expect(sortScores(rows).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("headlines", () => {
    const rows = [
      { id: "me", name: "Sam", score: 5, rank: 1 },
      { id: "p", name: "Priya", score: 3, rank: 2 },
    ];
    expect(headlineOf(rows, "me", "win")).toBe("You win");
    expect(headlineOf(rows, "p", "win")).toBe("So close. Sam got there first.");
    expect(headlineOf(rows, "x", "win")).toBe("Sam wins");
    expect(headlineOf([{ id: "a", name: "A", score: 2, rank: 1 }, { id: "b", name: "B", score: 2, rank: 1 }], "a", "timeUp")).toBe("It's a tie");
    expect(headlineOf([{ id: "a", name: "A", score: 0, rank: 0 }], "a", "timeUp")).toBe("Time's up");
  });
});

describe("interaction prompts", () => {
  const it0 = (over: Partial<Interactable>): Interactable => ({ id: "x", kind: "mount", name: "Dragon", verb: "use", flies: true, params: {}, bounds: { min: [0, 0, 2], max: [2, 2, 4] }, ...over });
  const base = { riderName: null, bridgeOpen: false, cropStage: 0, ridingThis: false };

  it("copy per kind, occupied mounts are disabled", () => {
    expect(promptFor(it0({}), base)).toEqual({ text: "Ride the dragon", action: "mount", disabled: false });
    expect(promptFor(it0({}), { ...base, riderName: "Priya" })).toEqual({ text: "Priya is riding", action: "mount", disabled: true });
    expect(promptFor(it0({}), { ...base, ridingThis: true }).action).toBe("dismount");
    expect(promptFor(it0({ kind: "drawbridge", name: "Bridge" }), { ...base, bridgeOpen: true }).text).toBe("Raise the drawbridge");
    expect(promptFor(it0({ kind: "chest" }), base).action).toBe("open");
    expect(promptFor(it0({ kind: "interact", verb: "talk", name: "Old Tom" }), base).text).toBe("Talk to Old Tom");
    expect(promptFor(it0({ kind: "crop", params: { crop: "carrot", stages: 4 } }), { ...base, cropStage: 3 }).text).toBe("Harvest the carrots");
  });

  it("vehicle wording by kind: drive / ride / sail / fly", () => {
    const v = (name: string, kind?: string) => it0({ kind: "vehicle", name, flies: false, params: kind ? { kind } : {} });
    expect(promptFor(v("Tractor", "tractor"), base).text).toBe("Drive the tractor");
    expect(promptFor(v("Go-kart"), base).text).toBe("Drive the go-kart");
    expect(promptFor(v("Motorbike", "motorbike"), base).text).toBe("Ride the motorbike");
    expect(promptFor(v("Rowing boat", "boat"), base).text).toBe("Sail the rowing boat");
    expect(promptFor(v("Plane", "plane"), base).text).toBe("Fly the plane");
    expect(promptFor(v("Tractor", "tractor"), { ...base, riderName: "Priya" })).toEqual({ text: "Priya is driving", action: "mount", disabled: true });
    expect(promptFor(v("Tractor", "tractor"), { ...base, ridingThis: true })).toEqual({ text: "Get out", action: "dismount", disabled: false });
  });

  it("picks the nearest thing in reach that you face", () => {
    const a = it0({ id: "a", bounds: { min: [-0.5, 0, 1], max: [0.5, 2, 2] } }); // ahead (+z)
    const b = it0({ id: "b", bounds: { min: [-0.5, 0, -2], max: [0.5, 2, -1.5] } }); // behind
    const box = (i: Interactable) => i.bounds;
    expect(pickTarget([a, b], [0, 0, 0], 0, box, () => false)?.it.id).toBe("a");
    expect(pickTarget([a, b], [0, 0, 0], 180, box, () => false)?.it.id).toBe("b");
    expect(pickTarget([a], [0, 0, 0], 0, box, (id) => id === "a")).toBeNull();
    expect(pickTarget([a], [0, 0, -10], 0, box, () => false)).toBeNull();
    expect(distToBox([0, 1, 0], { min: [-1, 0, -1], max: [1, 2, 1] })).toBe(0);
  });
});

describe("room state readers", () => {
  const map = (o: Record<string, unknown>) => ({ forEach: (fn: (v: unknown, k: string) => void) => Object.entries(o).forEach(([k, v]) => fn(v, k)) });

  it("reads dynamic rows, rounds and environment defensively", () => {
    const st = {
      dynamic: map({ d1: { id: "d1", kind: "mount", x: 1, y: 2, z: 3, qw: 1, flags: DYN.ridden | DYN.airborne, riderUserId: "u1" } }),
      round: { roundId: "r1", stage: "countdown", mode: "race", startsAt: 123, hostLocked: true, scores: map({ u1: { id: "u1", score: 2, rank: 1 } }) },
      environment: { weather: "snow", lakeFrozen: true },
    };
    const d = readDynamic(st).get("d1")!;
    expect(d.position).toEqual([1, 2, 3]);
    expect(d.flags & DYN.airborne).toBeTruthy();
    const r = readRound(st);
    expect(r.stage).toBe("countdown");
    expect(r.hostLocked).toBe(true);
    expect(r.scores[0]).toMatchObject({ id: "u1", score: 2, rank: 1, checkpoint: -1, finishedMs: -1 });
    expect(readEnv(st)).toMatchObject({ weather: "snow", lakeFrozen: true, flightAllowed: true });
    expect(readRound({})).toBe(EMPTY_ROUND);
    expect(readRound({ round: { stage: "nonsense" } }).stage).toBe("lobby");
  });
});

describe("dynamics helpers", () => {
  it("yaw round-trips through quaternions", () => {
    for (const y of [0, 45, 90, -135, 179]) expect(yawOfQuat(quatYaw(y))).toBeCloseTo(y, 4);
  });
  it("mount looks", () => {
    expect(lookKind("dragon")).toBe("flyer");
    expect(lookKind("kart")).toBe("vehicle");
    expect(lookKind(null)).toBeNull();
  });
});

describe("room protocol additions", () => {
  const map = (o: Record<string, unknown>) => ({ forEach: (fn: (v: unknown, k: string) => void) => Object.entries(o).forEach(([k, v]) => fn(v, k)) });

  it("reads pitch / roll / speed and the grounded flag", () => {
    const st = { dynamic: map({ m: { id: "m", kind: "mount", qw: 1, vx: 3, vz: 4, flags: DYN.grounded, pitch: 12, roll: -20, speed: -2.5 }, old: { id: "old", kind: "mount", qw: 1, vx: 3, vz: 4, flags: 0 } }) };
    const rows = readDynamic(st);
    const m = rows.get("m")!;
    expect(m).toMatchObject({ pitch: 12, roll: -20, speed: -2.5 });
    expect(rowSpeed(m)).toBe(2.5);
    expect(rowAirborne(m)).toBe(false);
    const old = rows.get("old")!;
    expect(old.speed).toBeNull();
    expect(rowSpeed(old)).toBe(5);
    expect(rowAirborne({ flags: DYN.airborne })).toBe(true);
  });

  it("banks mounts around their replicated heading", () => {
    const q = quatYaw(90);
    expect(bankedRotation(q, 0, 0)).toBe(q);
    const b = bankedRotation(q, 10, 25);
    expect(yawOfQuat(b)).toBeCloseTo(90, 3);
    bodyRotation(90, 10, 25).forEach((v, i) => expect(b[i]).toBeCloseTo(v, 9));
  });

  it("takes the mount's attitude and signed speed from the row when sent", () => {
    const row = readDynamic({ dynamic: map({ d: { id: "d", kind: "mount", qw: 1, vz: 6, flags: DYN.airborne, pitch: 8, roll: 15, speed: 6 } }) }).get("d")!;
    const s = fromRow(DRAGON_DEF, row, null);
    expect(s).toMatchObject({ pitch: 8, roll: 15, speed: 6, grounded: false });
  });

  it("host lock: the server message wins and only the holder may run rounds", () => {
    const lock = readHostLock({ locked: true, holderId: "owner1", source: "rules", changedAt: 5 })!;
    expect(lock).toEqual({ locked: true, holderId: "owner1", source: "rules", changedAt: 5, open: false });
    expect(readHostLock({ locked: false, holderId: null, source: "rules", changedAt: 5, open: true })!.open).toBe(true);
    expect(readHostLock({ nope: 1 })).toBeNull();
    expect(withHostLock(EMPTY_ROUND, lock).hostLocked).toBe(true);
    expect(withHostLock(EMPTY_ROUND, null)).toBe(EMPTY_ROUND);
    expect(mayControlRound("owner", "owner1", true, "owner1")).toBe(true);
    expect(mayControlRound("owner", "coOwner", true, "owner1")).toBe(false);
    expect(mayControlRound("builder", "b1", true, null)).toBe(false);
    expect(mayControlRound("owner", "o", true, null)).toBe(true);
    expect(mayControlRound("builder", "b1", false, null)).toBe(true);
    expect(mayControlRound("player", "p1", false, null)).toBe(false);
    // Open room (a published game): any player may run rounds while unlocked, never a spectator.
    expect(mayControlRound("player", "p1", false, null, true)).toBe(true);
    expect(mayControlRound("spectator", "s1", false, null, true)).toBe(false);
    expect(mayControlRound("player", "p1", true, "owner1", true)).toBe(false);
  });

  it("the objective follows the active round's rules, not queued document rules", () => {
    const doc = world({ mode: "race", laps: 3 });
    const active = { ...DEFAULT_RULES, mode: "race", laps: 1 } as GameRules;
    expect(objectiveOf(doc).goal).toBe("Race 3 laps");
    expect(objectiveOf({ ...doc, rules: active }).goal).toBe("Race to the finish");
  });
});
