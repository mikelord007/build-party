/**
 * The seeded example world ("Dragon Keep", src/world/seed-example.ts) on a real world server with
 * the FIXTURE planner (deterministic rules, not a model) and the real worker / checks / commit path:
 *  - seeding twice creates exactly one world, one named save and one public release;
 *  - every agent check (castle + final forest entranceUsable, chest reachability) passed;
 *  - the content is there (castle + drawbridge deck, dragon with patrol + mount, 5 chests with the
 *    treasure-hunt rules, forest, terrain lake) and provenance is labelled as a fixture-planner seed;
 *  - in a real room: the castle drawbridge raises / lowers on interact, the circling dragon can be
 *    mounted and dismounted, and the owner starts the treasure-hunt round and a chest pays out;
 *  - the release is listed by the public gallery (signed out).
 * Only character placement uses the server teleport seam; everything else goes over the wire / REST.
 */
import { getEntity, worldTransform } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_DESCRIPTION, EXAMPLE_TITLE, SEED_MARKER, seedExampleWorld, type SeedExampleResult } from "../src/world/seed-example.js";
import { WorldView } from "../src/orchestrator/world-view.js";
import { as } from "./helpers.js";
import { startAgentServer, stateOf, type AgentServer } from "./agents-helpers.js";
import { dyn, type GameClient, interact, me, place, roomOf, score, sleep, tagged, type V3, waitFor, worldPos } from "./gameplay-helpers.js";
import { joinWorld } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

let s: AgentServer;
let first: SeedExampleResult;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

const seed = () => seedExampleWorld({ baseUrl: s.baseUrl, origin: s.config.appOrigin, config: s.config, db: s.db, services: s.world.services, log: (l) => process.stdout.write(`[seed] ${l}\n`) });

async function counts(worldId: string) {
  const q = async (sql: string, p: unknown[] = []) => Number((await s.db.query<{ n: number }>(sql, p)).rows[0]!.n);
  return {
    worlds: await q(`SELECT count(*)::int AS n FROM worlds WHERE title = $1 AND deleted_at IS NULL`, [EXAMPLE_TITLE]),
    saves: await q(`SELECT count(*)::int AS n FROM checkpoints WHERE world_id = $1 AND kind = 'named_save'`, [worldId]),
    releases: await q(`SELECT count(*)::int AS n FROM releases WHERE world_id = $1`, [worldId]),
    seededRows: await q(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'example.seeded'`),
  };
}

describe("seeded example world (Dragon Keep, fixture planner, real worker + commit path)", () => {
  it("seeds once through agent jobs: second run is a no-op; checks passed; content and provenance labels", async () => {
    first = await seed();
    expect(first.status).toBe("seeded");
    expect(first.saveId).toBeTruthy();
    expect(first.releaseId).toBeTruthy();
    expect(first.recoveryLink?.url).toMatch(/^http/);
    expect(first.jobs.map((j) => j.step)).toEqual(["castle", "treasure", "dragon", "mount", "forest"]);
    for (const j of first.jobs) expect(j.planner, j.step).toBe("fixture");
    process.stdout.write(`[seed] checks ${JSON.stringify(first.checks)}\n[seed] notes ${JSON.stringify(first.jobs.map((j) => [j.step, j.notes]))}\n`);

    // Castle entrance (the agents' entranceUsable check): on the castle, and again after the forest (final content).
    const entrance = first.checks.filter((c) => c.test === "entranceUsable");
    expect(entrance.filter((c) => c.step === "castle").at(-1)?.pass).toBe(true);
    expect(entrance.filter((c) => c.step === "forest").at(-1)?.pass).toBe(true);
    expect(first.checks.filter((c) => c.step === "treasure" && c.test === "reachability").at(-1)?.pass).toBe(true);
    for (const j of first.jobs) expect(j.notes.join(" "), j.step).not.toMatch(/couldn't confirm/);

    // Idempotent: nothing new on the second run (DB detection; no marker file involved).
    const before = await counts(first.worldId);
    expect(before).toEqual({ worlds: 1, saves: 1, releases: 1, seededRows: 1 });
    const second = await seed();
    expect(second.status).toBe("alreadySeeded");
    expect(second).toMatchObject({ worldId: first.worldId, saveId: first.saveId, releaseId: first.releaseId, recoveryLink: null, owner: null });
    expect(await counts(first.worldId)).toEqual(before);

    // Provenance labels.
    const w = (await s.db.query<{ description: string; createdFromPrompt: string | null }>(`SELECT description, created_from_prompt AS "createdFromPrompt" FROM worlds WHERE id = $1`, [first.worldId])).rows[0]!;
    expect(w.description).toBe(EXAMPLE_DESCRIPTION);
    expect(w.description.startsWith(SEED_MARKER)).toBe(true);
    expect(w.description).toMatch(/fixture planner/);
    expect(w.description).toMatch(/not an AI model/);
    const rel = (await s.db.query<{ description: string; visibility: string }>(`SELECT description, visibility FROM releases WHERE id = $1`, [first.releaseId])).rows[0]!;
    expect(rel.visibility).toBe("public");
    expect(rel.description).toMatch(/fixture planner \(deterministic rules, not AI\)/);
    const audit = (await s.db.query<{ details: any }>(`SELECT details FROM audit_log WHERE action = 'example.seeded'`)).rows[0]!.details;
    expect(audit).toMatchObject({ seed: "dragon-keep", planner: "fixture", saveId: first.saveId, releaseId: first.releaseId });

    // Content of the committed head.
    const { state: st } = await stateOf(s, first.worldId);
    const roots = Object.values(st.entities).filter((e) => e.parent === null);
    const castles = roots.filter((e) => e.tags.includes("castle"));
    expect(castles).toHaveLength(1);
    const deck = Object.values(st.entities).find((e) => e.tags.includes("drawbridge") && e.tags.includes("hinged") && e.behaviours.some((b) => b.key === "drawbridge"));
    expect(deck, "castle drawbridge deck").toBeDefined();
    const dragons = roots.filter((e) => e.tags.includes("dragon"));
    expect(dragons).toHaveLength(1);
    expect(dragons[0]!.behaviours.map((b) => b.key).sort()).toEqual(["mount", "patrol"]);
    const chests = roots.filter((e) => e.behaviours.some((b) => b.key === "chest"));
    expect(chests).toHaveLength(5);
    expect(st.rules.mode).toBe("treasureHunt");
    expect(st.rules.winCondition).toEqual({ kind: "firstToScore", score: 300 });
    expect(roots.some((e) => e.name === "Castle forest")).toBe(true);
    const lm = new WorldView(st, null).terrain.landmarks;
    expect(lm.lakeCentre).not.toBeNull();
    expect(lm.lakeSurface).not.toBeNull();
    process.stdout.write(
      `[seed] world ${first.worldId} rev ${st.revision}: ${Object.keys(st.entities).length} entities, ${roots.length} roots; castle ${castles[0]!.id}, deck ${deck!.id}, dragon ${dragons[0]!.id}, chests ${chests.map((c) => c.id).join(",")}; rules ${JSON.stringify({ mode: st.rules.mode, winCondition: st.rules.winCondition, roundDurationSec: st.rules.roundDurationSec })}; lake ${JSON.stringify(lm.lakeCentre)}\n`,
    );
  }, 1_200_000);

  it("the release is in the public gallery (signed out)", async () => {
    const g = await as(s.baseUrl, null).get("/api/gallery?limit=50");
    expect(g.status).toBe(200);
    const card = g.body.cards.find((c: { releaseId: string }) => c.releaseId === first.releaseId);
    expect(card).toBeDefined();
    expect(card.title).toBe(EXAMPLE_TITLE);
    expect(card.remixAllowed).toBe(true);
  });

  it("in a real room: the drawbridge works, the circling dragon can be ridden, the treasure-hunt round starts and a chest pays out", async () => {
    const owner = { userId: first.owner!.userId, token: first.owner!.token ?? "", cookie: first.owner!.cookie, displayName: "Build Party Example" };
    const j = await joinWorld(s, owner, first.worldId);
    await j.next("world.snapshot", undefined, 10_000);
    const A = Object.assign(j, { guest: owner, userId: owner.userId, sessionId: j.room.sessionId, seq: 1 }) as GameClient;
    const S = s as any;
    const { state: st } = await stateOf(s, first.worldId);
    const castle = Object.values(st.entities).find((e) => e.parent === null && e.tags.includes("castle"))!;

    // Drawbridge: stand on the deck's outer end, interact -> it rotates up and the collider follows; interact again -> down.
    const bridge = tagged(S, first.worldId, "drawbridge", castle.id).find((id) => st.entities[id]!.tags.includes("kinematic"))!;
    expect(bridge).toBeTruthy();
    const len = ((st.entities[bridge]!.anchors as any).outerEnd.position as number[])[2]!;
    const phys = () => roomOf(A).physicsWorld;
    const mid = worldPos(S, first.worldId, bridge, [0, 0, len * 0.5]);
    const deckHit = () => phys().raycast(add(mid, [0, 6, 0]), [0, -1, 0], 12)?.id;
    await waitFor(() => deckHit() === bridge, 5_000, "bridge down at start");
    await place(A, add(worldPos(S, first.worldId, bridge, [0, 0, len * 0.85]), [0, 0.6, 0]), 400);
    interact(A, bridge);
    const q0 = worldTransform(st, bridge).rotation;
    const turned = () => {
      const d = dyn(A, bridge);
      if (!d) return 0;
      const dot = Math.abs(d.qx * q0[0] + d.qy * q0[1] + d.qz * q0[2] + d.qw * q0[3]);
      return 2 * Math.acos(Math.min(1, dot));
    };
    await waitFor(() => turned() > 0.6, 8_000, "bridge raises");
    await waitFor(() => deckHit() !== bridge, 8_000, "collider follows the deck");
    await place(A, add(worldPos(S, first.worldId, bridge, [0, 0, 0]), [0, 1.5, -2]), 400);
    interact(A, bridge);
    await waitFor(() => deckHit() === bridge, 10_000, "bridge lowered again");

    // Dragon: circling (it moves); teleport beside its live pose and interact until mounted.
    const dragon = Object.values(st.entities).find((e) => e.parent === null && e.tags.includes("dragon"))!;
    await waitFor(() => dyn(A, dragon.id) !== undefined, 8_000, "dragon replicated");
    const d0 = { x: dyn(A, dragon.id).x, z: dyn(A, dragon.id).z };
    await sleep(1_500);
    expect(Math.hypot(dyn(A, dragon.id).x - d0.x, dyn(A, dragon.id).z - d0.z), "dragon is circling").toBeGreaterThan(3);
    const b = dragon.bounds;
    const side = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) / 2 + 1.2;
    for (let attempt = 0; attempt < 12 && me(A).mountId !== dragon.id; attempt++) {
      const d = dyn(A, dragon.id);
      await place(A, [d.x + side, d.y + 0.5, d.z], 70);
      interact(A, dragon.id);
      await waitFor(() => me(A).mountId === dragon.id, 600, "mounted").catch(() => undefined);
    }
    expect(me(A).mountId).toBe(dragon.id);
    await waitFor(() => dyn(A, dragon.id)?.riderUserId === A.userId, 3_000, "rider replicated");
    await sleep(350);
    interact(A, dragon.id);
    await waitFor(() => me(A).mountId === "", 4_000, "dismounted");

    // Treasure hunt: the owner starts the round; the chests are live; one pays out 100 coins.
    A.send("round.start", { countdownSec: 0 });
    const started = await A.next("round.start", undefined, 8_000);
    expect(started.mode).toBe("treasureHunt");
    await waitFor(() => A.room.state.round?.stage === "active", 8_000, "round active");
    await sleep(250);
    const chests = Object.values(st.entities).filter((e) => e.parent === null && e.behaviours.some((x) => x.key === "chest")).map((e) => e.id);
    expect(chests).toHaveLength(5);
    for (const id of chests) expect(getEntity(st, id)).toBeDefined();
    const target = chests[0]!;
    for (let attempt = 0; attempt < 4 && score(A, A.userId) < 100; attempt++) {
      await place(A, add(worldPos(S, first.worldId, target), [0, 0.3, attempt % 2 ? 1.6 : -1.6]), 350);
      interact(A, target);
      await waitFor(() => score(A, A.userId) === 100, 2_000, "chest pays out").catch(() => undefined);
    }
    expect(score(A, A.userId)).toBe(100);
    A.send("round.return", {});
    await waitFor(() => A.room.state.round.stage === "lobby", 5_000, "lobby");
    await A.room.leave(true);
  }, 180_000);
});
