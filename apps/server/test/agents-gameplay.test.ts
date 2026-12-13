/**
 * Gameplay prompts end to end with the FIXTURE planner (deterministic rules, labelled `fixture`;
 * not a model): create a world over REST, submit the prompt, wait for the commit, join the room
 * (a late joiner, so behaviours load from the committed revision), start a round, drive inputs over
 * the wire and assert the rule outcomes. Behaviours are compiled by the real game-sdk compiler and
 * stored by content hash; placement checks run in the real worker (`simulate` reachability).
 * Character placement uses the server teleport seam (as in gameplay-scenarios.test.ts).
 */
import { worldBounds } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events as jobEvents, selection, startAgentServer, submit, waitJob, type AgentServer } from "./agents-helpers.js";
import {
  addPrefab,
  charOf,
  commit,
  dist,
  dyn,
  gameWorld,
  type GameWorld,
  head,
  hold,
  interact,
  lateJoiner,
  me,
  nextEvent,
  place,
  roomOf,
  score,
  sleep,
  state,
  tagged,
  type V3,
  waitFor,
  worldPos,
} from "./gameplay-helpers.js";
import type { WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];
const CAN_FLY = 64;

let s: AgentServer;
const ws = () => s as unknown as WorldTestServer;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);
afterAll(async () => {
  await s?.stop();
}, 120_000);

type Sel = Parameters<typeof selection>[0];

/** Submit a prompt as the world owner, wait until applied and the room has the revision. */
async function ask(w: GameWorld, prompt: string, sel: Omit<Sel, "revision"> = {}) {
  const rev = state(ws(), w.worldId).revision;
  const { jobId, r } = await submit(s.baseUrl, w.owner.guest, w.worldId, { prompt, selection: selection({ revision: rev, ...sel }), baseRevision: rev });
  expect(r.status).toBe(202);
  const job = await waitJob(s.baseUrl, w.owner.guest, w.worldId, jobId, ["applied"], 240_000);
  expect(job.planner.source).toBe("fixture");
  const headRev = state(ws(), w.worldId).revision;
  await waitFor(() => w.owner.room.state.revision >= headRev, 10_000, "room has the job's revision");
  await roomOf(w.owner).settle();
  const ev = await jobEvents(s.baseUrl, w.owner.guest, w.worldId, jobId);
  for (const e of ev.events.filter((x) => x.kind === "step" && x.payload.status === "failed")) console.log(`[${prompt}] failed ${e.payload.stepId}: ${e.payload.code} ${e.payload.message} ${JSON.stringify(e.payload.details).slice(0, 1500)}`);
  const authored = Object.values(state(ws(), w.worldId).entities).filter((e) => e.author.jobId === jobId);
  console.log(`[${prompt}] steps=${job.steps.map((x: any) => `${x.key}:${x.status}`).join(",")} repairs=${JSON.stringify(job.planner.repairs)} notes=${JSON.stringify(job.result?.notes ?? [])}`);
  return { jobId, job, ev, authored };
}

/** Behaviour keys attached to an entity (all are compiled game-sdk documents stored by hash). */
function behaviourKeys(w: GameWorld, id: string): string[] {
  return state(ws(), w.worldId).entities[id]!.behaviours.map((b) => b.key);
}

async function expectBlobs(w: GameWorld, ids: string[]) {
  const disk = head(ws(), w.worldId).disk;
  for (const id of ids)
    for (const b of state(ws(), w.worldId).entities[id]!.behaviours) {
      if (b.ref.startsWith("builtin:")) continue;
      expect((await disk.getBlob(b.ref, "behaviour")).byteLength, `${id}/${b.key}`).toBeGreaterThan(10);
    }
}

async function startRound(w: GameWorld, j = w.owner) {
  j.send("round.start", { countdownSec: 0 });
  await waitFor(() => j.room.state.round?.stage === "active", 5_000, "round active");
  await sleep(250); // players are (re)placed on the tick after the start
}

describe("gameplay prompts (fixture planner, real compile, playable rounds)", () => {
  it('"raise it when the dragon comes close": drawbridge rises for a dragon during a round', async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    const A = w.owner;
    await commit(ws(), A, w.worldId, [addPrefab("castle", "castle", add(w.spawn, [0, 0, 45]), {}, 180)]);
    const st = state(ws(), w.worldId);
    const bridge = tagged(ws(), w.worldId, "drawbridge", "castle").find((id) => st.entities[id]!.tags.includes("kinematic"))!;
    const { job } = await ask(w, "raise it when the dragon comes close", { selected: [{ id: "castle", version: st.entities.castle!.version }] });
    expect(job.steps.map((x: any) => x.key)).toEqual(["bridge"]);
    expect(behaviourKeys(w, bridge)).toContain("drawbridge");
    await expectBlobs(w, [bridge]);

    const L = await lateJoiner(ws(), w, "Lea");
    const len = ((state(ws(), w.worldId).entities[bridge]!.anchors as any).outerEnd.position as number[])[2]!;
    const mid = worldPos(ws(), w.worldId, bridge, [0, 0, len * 0.5]);
    const deckHit = () => roomOf(L).physicsWorld.raycast(add(mid, [0, 6, 0]), [0, -1, 0], 12)?.id;
    await startRound(w);
    await sleep(500);
    expect(deckHit()).toBe(bridge); // no dragon yet: the deck is down
    const gate = worldPos(ws(), w.worldId, bridge, [0, 0, len]);
    await commit(ws(), A, w.worldId, [addPrefab("dragon", "dragon", add(gate, [8, 0, 4]))]);
    await waitFor(() => deckHit() !== bridge, 8_000, "dragon nearby raises the bridge");
  }, 300_000);

  it('"have a dragon circle the castle": a placed dragon orbits the castle', async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    const A = w.owner;
    await commit(ws(), A, w.worldId, [addPrefab("castle", "castle", add(w.spawn, [0, 0, 45]), {}, 180)]);
    const { job, authored } = await ask(w, "have a dragon circle the castle");
    expect(job.steps.map((x: any) => x.key)).toEqual(["dragon", "patrol"]);
    const dragon = authored.find((e) => e.parent === null && e.assets.prefab?.id === "dragon")!;
    expect(dragon).toBeTruthy();
    expect(behaviourKeys(w, dragon.id)).toContain("patrol");
    await expectBlobs(w, [dragon.id]);
    const b = worldBounds(state(ws(), w.worldId), "castle");
    const centre = [(b.min[0] + b.max[0]) / 2, (b.min[2] + b.max[2]) / 2];
    const radius = Math.round(Math.hypot(b.max[0] - b.min[0], b.max[2] - b.min[2]) / 2 + 14);

    const L = await lateJoiner(ws(), w, "Lea");
    await startRound(w);
    const r = () => {
      const d = dyn(L, dragon.id);
      return d ? Math.hypot(d.x - centre[0]!, d.z - centre[1]!) : -1;
    };
    await waitFor(() => Math.abs(r() - radius) < 4, 15_000, `dragon on its ${radius} m orbit`);
    const angle = () => Math.atan2(dyn(L, dragon.id).z - centre[1]!, dyn(L, dragon.id).x - centre[0]!);
    const a0 = angle();
    await sleep(2_000);
    let da = Math.abs(angle() - a0);
    if (da > Math.PI) da = 2 * Math.PI - da;
    expect(da).toBeGreaterThan(0.15); // moved along the circle
    expect(Math.abs(r() - radius)).toBeLessThan(4);
    expect(dyn(L, dragon.id).y).toBeGreaterThan(w.spawn[1] + 6); // flying
  }, 300_000);

  it('"make it friendly and let me ride it": the selected dragon is mounted and steered', async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    const A = w.owner;
    await commit(ws(), A, w.worldId, [addPrefab("dragon", "dragon", add(w.spawn, [10, 0, 10]))]);
    const v = state(ws(), w.worldId).entities.dragon!.version;
    await ask(w, "make it friendly and let me ride it", { selected: [{ id: "dragon", version: v }] });
    expect(behaviourKeys(w, "dragon")).toContain("mount");
    await expectBlobs(w, ["dragon"]);

    const L = await lateJoiner(ws(), w, "Lea");
    await startRound(w);
    const dp = worldPos(ws(), w.worldId, "dragon");
    await place(L, add(dp, [3.2, 0.2, 0]));
    interact(L, "dragon");
    await waitFor(() => me(L, A)?.mountId === "dragon", 4_000, "riding (seen by the owner)");
    const y0 = dyn(A, "dragon").y;
    await hold(L, { flyUp: true, move: [0, 1], yawDeg: 0 }, 1_500);
    await waitFor(() => dyn(A, "dragon").y > y0 + 2, 2_000, "dragon climbed");
  }, 300_000);

  it('"hide five chests around the island, give me 100 coins when I open one, first to five wins": reachable chests, treasure hunt round won', async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    const { job, ev, authored } = await ask(w, "hide five chests around the island, give me 100 coins when I open one, first to five wins");
    expect(job.steps.map((x: any) => x.key)).toEqual(["chests", "check-chests", "hunt"]);
    // The worker's reachability test ran and passed (possibly after moving a chest).
    expect(ev.events.some((e) => e.kind === "step" && e.payload.stepId === "check-chests" && e.payload.status === "done")).toBe(true);
    const chests = authored.filter((e) => e.parent === null && e.behaviours.length > 0).map((e) => e.id);
    expect(chests).toHaveLength(5);
    await expectBlobs(w, chests);
    const st = state(ws(), w.worldId);
    expect(st.rules.mode).toBe("treasureHunt");
    expect(st.rules.winCondition).toEqual({ kind: "firstToScore", score: 500 });
    // Spread around the island, not a cluster.
    const pos = chests.map((id) => worldPos(ws(), w.worldId, id));
    expect(Math.min(...pos.flatMap((p, i) => pos.slice(i + 1).map((q) => Math.hypot(p[0] - q[0], p[2] - q[2]))))).toBeGreaterThan(10);

    const L = await lateJoiner(ws(), w, "Lea");
    w.owner.send("round.start", { countdownSec: 0 });
    const started = await L.next("round.start");
    expect(started.mode).toBe("treasureHunt");
    await waitFor(() => L.room.state.round?.stage === "active", 5_000, "active");
    await sleep(250);
    for (const [i, id] of chests.entries()) {
      const p = worldPos(ws(), w.worldId, id);
      const toSpawn = [w.spawn[0] - p[0], w.spawn[2] - p[2]];
      const n = Math.hypot(toSpawn[0]!, toSpawn[1]!) || 1;
      await place(L, add(p, [(toSpawn[0]! / n) * 1.6, 0.3, (toSpawn[1]! / n) * 1.6]), 400);
      interact(L, id);
      if (i < 4) await waitFor(() => score(w.owner, L.userId) === (i + 1) * 100, 5_000, `chest ${i + 1} scored`);
    }
    const ended = await w.owner.next("round.end", undefined, 6_000);
    expect(ended.reason).toBe("winCondition");
    expect(ended.results[0]).toMatchObject({ id: L.userId, score: 500, rank: 1 });
  }, 300_000);

  it('"make it snow and turn the lake into ice": snow + a walkable frozen lake', async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    const { job } = await ask(w, "make it snow and turn the lake into ice");
    expect(job.steps.map((x: any) => x.key)).toEqual(["weather"]);
    const env = state(ws(), w.worldId).environment;
    expect(env.weather.kind).toBe("snow");
    expect(env.lakeFrozen).toBe(true);

    const L = await lateJoiner(ws(), w, "Lea");
    await waitFor(() => L.room.state.environment.weather === "snow" && L.room.state.environment.lakeFrozen === true, 5_000, "snow + ice replicated");
    await startRound(w);
    const lake = roomOf(L).physicsWorld.lakeBody as { centre: [number, number]; radius: number; level: number };
    const c: V3 = [lake.centre[0], lake.level, lake.centre[1]];
    await place(L, add(c, [-lake.radius * 0.6, 0.4, 0]), 400);
    await waitFor(() => me(L, w.owner)?.surface === "ice", 3_000, "standing on ice");
    await hold(L, { move: [0, 1], yawDeg: 90 }, 1_500);
    expect(me(L, w.owner).surface).not.toBe("water");
    expect(charOf(L).position[1]).toBeGreaterThan(lake.level - 0.5); // walking on the ice, not swimming
  }, 300_000);

  it('"build a track around the island": reachable checkpoints, a 3-lap race finished', async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    const { job, ev, authored } = await ask(w, "build a track around the island");
    expect(job.steps.map((x: any) => x.key)).toEqual(["track", "check-track", "drive-track", "race"]);
    expect(ev.events.some((e) => e.kind === "step" && e.payload.stepId === "drive-track" && e.payload.status === "done")).toBe(true);
    expect(ev.events.some((e) => e.kind === "step" && e.payload.stepId === "check-track" && e.payload.status === "done")).toBe(true);
    const track = authored.find((e) => e.parent === null)!;
    const st = state(ws(), w.worldId);
    expect(st.rules.mode).toBe("race");
    const cps = tagged(ws(), w.worldId, "checkpoint", track.id)
      .map((id) => ({ id, index: (st.entities[id]!.behaviours.find((b) => b.key === "checkpoint")?.params as any)?.index as number }))
      .filter((c) => Number.isInteger(c.index))
      .sort((a, b) => a.index - b.index);
    expect(cps.length).toBe(4);
    await expectBlobs(w, cps.map((c) => c.id));

    const L = await lateJoiner(ws(), w, "Lea");
    await startRound(w);
    const into = async (id: string) => {
      const p = add(worldPos(ws(), w.worldId, id), [0, 0.3, 0]);
      // Stay under the round's plausible-speed check (60 m/s) between gates.
      const wait = Math.max(300, (dist(charOf(L).position, p) / 60) * 1000 * 1.5 + 250);
      await sleep(wait);
      await place(L, p, 250);
    };
    for (let lap = 0; lap < 3; lap++) for (const k of [1, 2, 3, 0]) await into(cps[k]!.id);
    const fin = await nextEvent(w.owner, (e: any) => e.type === "finish" && e.userId === L.userId, 8_000);
    expect(fin.timeMs).toBeGreaterThan(0);
  }, 300_000);

  it('"let everyone fly": flight rule enabled, a player flies up in a round', async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    await commit(ws(), w.owner, w.worldId, [{ op: "rules.set", field: "flightAllowed", value: false }]);
    const { job } = await ask(w, "let everyone fly");
    expect(job.steps.map((x: any) => x.key)).toEqual(["flight"]);
    expect(state(ws(), w.worldId).rules.flightAllowed).toBe(true);

    const L = await lateJoiner(ws(), w, "Lea");
    await waitFor(() => L.room.state.environment.flightAllowed === true, 5_000, "flight replicated");
    await startRound(w);
    await waitFor(() => (me(L, w.owner)?.flags & CAN_FLY) !== 0, 3_000, "can fly");
    const y0 = charOf(L).position[1];
    await hold(L, { flyUp: true }, 1_200);
    expect(charOf(L).position[1]).toBeGreaterThan(y0 + 1);
  }, 300_000);
});

describe("paraphrase / combination (fixture planner)", () => {
  it('"two little towers beside the gate", then "make only the left one blue" from in front of and behind the gate', async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    const { landmarks } = await import("./agents-helpers.js");
    const lm = await landmarks(s, w.worldId);
    const site = lm.villageSite ?? lm.spawn;
    const hit: V3 = [site[0], site[1], site[2]];
    const front = { position: [site[0], site[1], site[2] - 60] as V3, facingYawDeg: 0 };
    await ask(w, "build a castle here", { hit, player: front });
    const t = await ask(w, "put two little towers beside the gate but leave room for horses", { hit, player: front });
    const comp = t.authored.find((e) => e.parent === null)!;
    const st0 = state(ws(), w.worldId);
    const towers = Object.values(st0.entities).filter((e) => e.parent === comp.id);
    expect(towers).toHaveLength(2);
    const cx = (id: string) => {
      const b = worldBounds(state(ws(), w.worldId), id);
      return (b.min[0] + b.max[0]) / 2;
    };
    const [plusX, minusX] = [...towers].sort((a, b) => cx(b.id) - cx(a.id)).map((e) => e.id) as [string, string];
    const colour = (id: string) => state(ws(), w.worldId).entities[id]!.material.baseColour.toUpperCase();
    const sel = () => towers.map((e) => ({ id: e.id, version: state(ws(), w.worldId).entities[e.id]!.version }));
    const centre = comp.transform.position;

    // Pose 1: in front of the gate looking +Z: left = +X.
    const p1 = await ask(w, "make only the left one blue", { selected: sel(), player: { position: [centre[0], centre[1], centre[2] - 40], facingYawDeg: 0 } });
    expect(p1.job.planner.fastPath).toBe(true);
    expect(colour(plusX)).toBe("#3060D0");
    expect(colour(minusX)).not.toBe("#3060D0");

    // Pose 2: behind it looking -Z: left and right swap, so "the left one" is now the -X tower.
    await ask(w, "make only the left one red", { selected: sel(), player: { position: [centre[0], centre[1], centre[2] + 40], facingYawDeg: 180 } });
    expect(colour(minusX)).toBe("#D03030");
    expect(colour(plusX)).toBe("#3060D0"); // untouched by the second request
  }, 400_000);
});
