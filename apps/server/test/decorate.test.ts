/**
 * The scenery (decoration) layer at the data level, without a server: a whole-island biome fill
 * becomes one root + one instanced batch per species that the real protocol engine accepts; a new
 * build clears the instances under it (and its inverse brings them back); scenery never causes a
 * spatial conflict for someone building concurrently.
 */
import { describe, expect, it } from "vitest";
import { type AttributedProposal, type Change, type WorldState, applyProposal, createWorldState } from "@buildparty/protocol";
import { contentHashSync, type DecorItem, type DecorSpecies, planDecoration } from "@buildparty/procgen";
import { buildTerrain } from "@buildparty/simulation";
import { SCENERY_ROOT, loadScenery, sceneryYield, writeScenery } from "../src/orchestrator/decorate.js";

function fakeDisk() {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async putBlob(kind: string, bytes: Uint8Array) {
      const hash = contentHashSync(bytes);
      blobs.set(hash, bytes);
      return { hash, kind, key: hash, size: bytes.byteLength, mime: "", created: true };
    },
    async getBlob(hash: string) {
      const b = blobs.get(hash);
      if (!b) throw new Error(`missing ${hash}`);
      return b;
    },
  } as never as import("@buildparty/archil").WorldDisk & { blobs: Map<string, Uint8Array> };
}

let n = 0;
function commit(st: WorldState, changes: Change[], reads: AttributedProposal["reads"] = [], baseRevision = st.revision): WorldState {
  const p = {
    schemaVersion: 1,
    operationId: `op-test-${++n}`,
    worldId: st.worldId,
    branchId: st.branchId,
    baseRevision,
    reads,
    changes,
    actor: { userId: "usr_t", role: "owner", via: "agent", jobId: `job_t${n}` },
  } as unknown as AttributedProposal;
  const r = applyProposal(st, p);
  if (!r.ok) throw new Error(JSON.stringify(r).slice(0, 800));
  return r.state;
}

const adds = (w: { adds: unknown[]; changes: Change[] }) => [...w.adds.map((e) => ({ op: "add", entity: e }) as Change), ...w.changes];

describe("scenery layer", () => {
  it("fills, yields to a new build, undoes, and never conflicts with building", async () => {
    const disk = fakeDisk();
    let st = createWorldState({ worldId: "wld_scenery" });
    const terrain = buildTerrain(st.terrain.descriptor, st.terrain.edits);
    const plan = planDecoration({ seed: "t", heightfield: terrain.heightfield, landmarks: terrain.landmarks, biome: "temperate" });
    expect(plan.stats.total).toBeGreaterThan(2000);
    const base = st.revision;

    const w = await writeScenery(disk, st, await loadScenery(disk, st), new Map(Object.entries(plan.items) as Array<[DecorSpecies, DecorItem[]]>), { biome: "temperate", theme: "medieval" });
    st = commit(st, adds(w));
    const batches = Object.values(st.entities).filter((e) => e.parent === SCENERY_ROOT);
    expect(st.entities[SCENERY_ROOT]?.tags).toContain("decor");
    expect(batches.length).toBe(Object.keys(plan.items).length);
    // Few entities: one per species, each instanced, linked to its instance document.
    expect(batches.length).toBeLessThan(60);
    for (const b of batches) {
      expect(b.tags).toEqual(expect.arrayContaining(["decor", "instanced", "noPick"]));
      expect(b.assets.instancing?.instances).toMatch(/^sha256:/);
      expect(disk.blobs.has(b.assets.model!)).toBe(true);
    }
    const oak = st.entities["scenery-oak"]!;
    expect(oak.collision.shape.kind).toBe("meshProxy");
    expect(st.entities["scenery-grass-tuft"]?.collision.shape.kind ?? "none").toBe("none");

    // Someone else builds anywhere on the map, having read the region before the scenery landed:
    // decoration is not an occupant, so there is no spatial conflict.
    const spot = (plan.items.oak ?? plan.items.pine)![0]!;
    const box: { min: [number, number, number]; max: [number, number, number] } = { min: [spot[0] - 6, spot[1] - 1, spot[2] - 6], max: [spot[0] + 6, spot[1] + 8, spot[2] + 6] };
    st = commit(
      st,
      [
        {
          op: "add",
          entity: {
            id: "hut",
            parent: null,
            group: null,
            type: "structure",
            name: "Hut",
            transform: { position: [spot[0], spot[1], spot[2]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            bounds: { min: [-6, 0, -6], max: [6, 8, 6] },
            tags: ["hut"],
            material: { baseColour: "#AA8866", roughness: 0.8, metalness: 0, opacity: 1 },
            assets: {},
            collision: { shape: { kind: "box", halfExtents: [6, 4, 6], centre: [0, 4, 0] }, mode: "solid", friction: 0.6 },
            behaviours: [],
            anchors: {},
          },
        } as Change,
      ],
      [{ region: box as never, terrain: true }],
      base,
    );

    // The build yields: instances under it go, nothing else changes.
    const before = await loadScenery(disk, st);
    const y = await sceneryYield(disk, st, ["hut"]);
    expect(y).not.toBeNull();
    st = commit(st, adds(y!), y!.reads);
    const after = await loadScenery(disk, st);
    let removed = 0;
    for (const [s, b] of after.batches) {
      removed += before.batches.get(s)!.items.length - b.items.length;
      for (const it of b.items) expect(it[0] > box.min[0] + 0.5 && it[0] < box.max[0] - 0.5 && it[2] > box.min[2] + 0.5 && it[2] < box.max[2] - 0.5).toBe(false);
    }
    expect(removed).toBeGreaterThan(0);
    expect(await sceneryYield(disk, st, ["hut"])).toBeNull();

    // Undo of the yield restores the exact previous layout.
    st = commit(st, y!.inverse);
    const restored = await loadScenery(disk, st);
    for (const [s, b] of restored.batches) expect(b.items).toEqual(before.batches.get(s)!.items);
  });
});
