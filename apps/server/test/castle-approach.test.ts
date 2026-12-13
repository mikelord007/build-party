/**
 * "Castle on the hill" end to end: the worker's generateStructure places a castle on the island
 * hilltop (facing the village) and proposes the site works (foundation flatten, graded approach
 * ramp, path paint). Those proposals and the castle are committed through a real room proposal,
 * then a player walks over the wire (player.input at 30 Hz) from the village up the ramp, over the
 * lowered drawbridge, under the raised portcullis and into the courtyard. Only the start position
 * uses the server teleport seam.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEntity, resolveAnchor } from "@buildparty/protocol";
import { buildTerrain, heightAt } from "@buildparty/simulation";
import { runJob } from "@buildparty/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPrefab, charOf, commit, gameWorld, place, state, type V3, walkTo } from "./gameplay-helpers.js";
import { startWorldServer, type WorldTestServer } from "./world-helpers.js";

async function generateStructure(args: unknown): Promise<any> {
  const dir = await mkdtemp(join(tmpdir(), "bp-castle-approach-"));
  try {
    const job = join(dir, "job");
    await mkdir(job, { recursive: true });
    await writeFile(join(job, "job-input.json"), JSON.stringify({ schemaVersion: 1, jobId: "job_castle_approach", toolVersion: 1, seed: 1, tool: "generateStructure", args }));
    const out = await runJob(job, { runnerPath: null, sink: () => {} });
    if (out.exitCode !== 0) throw new Error(`generateStructure failed: ${JSON.stringify(out.output?.error)}`);
    return out.output!.result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("castle approach (real room, walked over the wire)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  it("a player walks from the village up the approach ramp, over the lowered drawbridge, into the courtyard", async () => {
    const w = await gameWorld(s, { terrain: "island", builders: 0 });
    const A = w.owner;
    const st0 = state(s, w.worldId);
    const terrain = { descriptor: st0.terrain.descriptor, edits: st0.terrain.edits };
    const lm = buildTerrain(terrain.descriptor, terrain.edits).landmarks;
    const village: [number, number] = [lm.villageSite[0], lm.villageSite[2]];

    // Worker: castle on the hilltop facing the village, with the proposed site works.
    const g = await generateStructure({ recipe: { kind: "castle", seed: 3 }, rootId: "castle_main", placement: { position: [lm.hilltop[0], lm.hilltop[2]], faceToward: village }, terrain, lods: false, preview: false });
    const pl = g.placement;
    expect(pl.terrainEdits.map((c: any) => c.edit.kind)).toContain("ramp");
    expect(pl.approach.landed).toBe(true);
    expect(pl.approach.maxSlopeDeg).toBeLessThan(20);

    // Commit the proposed terrain edits and the castle (same recipe, same transform) in one proposal.
    await commit(s, A, w.worldId, [...pl.terrainEdits, addPrefab("castle_main", "castle", g.transform.position, { seed: 3 }, pl.yawDeg)]);
    const st = state(s, w.worldId);
    expect(st.terrain.edits.map((e) => e.edit.kind)).toEqual(expect.arrayContaining(["flatten", "ramp", "paint"]));
    expect(getEntity(st, "castle_main")).toBeDefined();
    const anchor = (name: string): V3 => {
      const r = resolveAnchor(st, "castle_main", name);
      expect(r, name).not.toBeNull();
      return [r!.position[0], r!.position[1], r!.position[2]];
    };
    const entrance = anchor("entrance"), gateInside = anchor("gateInside"), courtyard = anchor("courtyard");
    expect(Math.hypot(entrance[0] - pl.approach.from[0], entrance[2] - pl.approach.from[2])).toBeLessThan(0.05);

    // Start at the village (teleport seam), then walk only with player.input.
    const hf = buildTerrain(st.terrain.descriptor, st.terrain.edits).heightfield;
    await place(A, [village[0], heightAt(hf, village[0], village[1]) + 0.3, village[1]], 600);
    const foot: V3 = pl.approach.to;
    const route: [string, V3, number][] = [
      ["ramp foot", foot, 60_000],
      ["entrance (ramp top)", entrance, 20_000],
      ["gate passage", gateInside, 15_000],
      ["courtyard", courtyard, 15_000],
    ];
    for (const [label, target, ms] of route) {
      const ok = await walkTo(A, target, ms, label === "courtyard" ? 1.5 : 2.0);
      const c = charOf(A).position as V3;
      expect(ok, `${label}: player stopped at ${c.map((v) => v.toFixed(2)).join(", ")} (target ${target.map((v) => v.toFixed(2)).join(", ")})`).toBe(true);
    }
    const end = charOf(A).position as V3;
    expect(Math.hypot(end[0] - courtyard[0], end[2] - courtyard[2])).toBeLessThan(1.5);
    expect(Math.abs(end[1] - courtyard[1])).toBeLessThan(1.0); // on the courtyard floor, not under / over it
  }, 180_000);
});
