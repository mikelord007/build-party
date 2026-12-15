/**
 * The world decoration layer ("scenery"): biome-aware trees, bushes, ground cover, rocks and small
 * landmarks, drawn as hardware-instanced batches.
 *
 * Data model (compact, editable, undoable):
 * - one root group `scenery` (tags `decor`, `scenery`, `biome-<id>`), and under it
 * - one batch entity per species `scenery-<species>` (tags `decor`, `instanced`, `noPick`, species):
 *   `assets.model` = the species prototype GLB (LOD levels in one file, colours baked),
 *   `assets.recipe` = its `decor` recipe, `assets.instancing = {batch, instances}` where `instances`
 *   is the instance document ([x, y, z, yaw, scale, r, g, b] per instance), and a `meshProxy`
 *   collision of simple prisms for trunks and boulders only (walk-through otherwise).
 * Every edit (fill, clear, a build displacing trees) rewrites whole batch fields with `before`
 * values and pushes the inverse, so undo restores the previous layout exactly.
 *
 * Decoration never blocks building: the conflict engine ignores `decor` entities for spatial reads
 * (protocol `isDecorEntity`), placement ignores them as obstacles, and when a job commits new solid
 * things the orchestrator calls {@link sceneryYield} to clear the instances underneath.
 */
import type { WorldDisk } from "@buildparty/archil";
import {
  BIOME_KITS,
  DECOR_INFO,
  DENSITY_PRESETS,
  type DecorBiome,
  type DecorItem,
  type DecorKeepOut,
  type DecorModel,
  type DecorSpecies,
  type Theme,
  biomeFor,
  decorBatchBounds,
  decorBlocked,
  decorCollision,
  decorInstanceDoc,
  decorModel,
  planDecoration,
} from "@buildparty/procgen";
import { type Change, DEFAULT_MATERIAL, type Entity, type EntityContent, type Read, type WorldState, canonicalJson, utf8Encode, worldBounds } from "@buildparty/protocol";
import { obstaclesFromWorld } from "@buildparty/simulation";
import { ToolError } from "../ai/provider.js";
import type { ActArgsOf } from "./plan.js";
import { type ExecCtx, type StepOutput, emptyOutput } from "./tools.js";

export const SCENERY_ROOT = "scenery";
export const sceneryBatchId = (s: DecorSpecies) => `scenery-${s}`.slice(0, 64);
/** Instances in the whole layer (all species). */
export const SCENERY_MAX_INSTANCES = 6000;

type V3 = [number, number, number];

// ---------------------------------------------------------------------------------------------
// Caches (models are deterministic per species + theme; instance docs are content-addressed)
// ---------------------------------------------------------------------------------------------

const models = new Map<string, DecorModel>();
function modelFor(species: DecorSpecies, theme: Theme): DecorModel {
  const k = `${species}|${theme}`;
  let m = models.get(k);
  if (!m) {
    m = decorModel(species, theme);
    if (models.size > 400) models.clear();
    models.set(k, m);
  }
  return m;
}

const docs = new Map<string, DecorItem[]>();
async function readItems(disk: WorldDisk, hash: string | undefined): Promise<DecorItem[]> {
  if (!hash) return [];
  const hit = docs.get(hash);
  if (hit) return hit;
  try {
    const doc = JSON.parse(new TextDecoder().decode(await disk.getBlob(hash as never))) as { items?: unknown };
    const items = Array.isArray(doc.items) ? (doc.items as number[][]).filter((i) => Array.isArray(i) && i.length >= 5).map((i) => [i[0]!, i[1]!, i[2]!, i[3]!, i[4]!, i[5] ?? 1, i[6] ?? 1, i[7] ?? 1] as DecorItem) : [];
    if (docs.size > 600) docs.clear();
    docs.set(hash, items);
    return items;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Reading the layer
// ---------------------------------------------------------------------------------------------

export interface SceneryBatch {
  species: DecorSpecies;
  entity: Entity;
  items: DecorItem[];
}

export interface Scenery {
  root: Entity | null;
  batches: Map<DecorSpecies, SceneryBatch>;
  biome: DecorBiome | null;
}

export function isSceneryBatch(e: Entity): boolean {
  return e.parent === SCENERY_ROOT && e.tags.includes("decor") && !!e.assets.instancing;
}

export async function loadScenery(disk: WorldDisk, st: WorldState): Promise<Scenery> {
  const root = st.entities[SCENERY_ROOT] ?? null;
  const batches = new Map<DecorSpecies, SceneryBatch>();
  if (root) {
    for (const e of Object.values(st.entities)) {
      if (!isSceneryBatch(e)) continue;
      const species = e.assets.instancing!.batch as DecorSpecies;
      if (!(species in DECOR_INFO)) continue;
      batches.set(species, { species, entity: e, items: await readItems(disk, e.assets.instancing!.instances) });
    }
  }
  const tag = root?.tags.find((t) => t.startsWith("biome-"))?.slice(6) as DecorBiome | undefined;
  return { root, batches, biome: tag && tag in BIOME_KITS ? tag : null };
}

// ---------------------------------------------------------------------------------------------
// Keep-outs (what decoration stays clear of)
// ---------------------------------------------------------------------------------------------

const TRACK_TAGS = ["race-track", "track", "path", "road", "bridge", "spawn-pad", "checkpoint"];

/** Builds, tracks, entrances and spawn pads of a world as keep-out shapes for the planner. */
export function worldKeepOuts(st: WorldState, margin = 1.2): DecorKeepOut[] {
  const out: DecorKeepOut[] = [];
  for (const o of obstaclesFromWorld(st)) {
    const e = st.entities[o.id]!;
    if (e.assets.instancing) continue; // other scatter batches: their bounds cover whole areas
    out.push({ kind: "rect", minX: o.bounds.min[0] - margin, minZ: o.bounds.min[2] - margin, maxX: o.bounds.max[0] + margin, maxZ: o.bounds.max[2] + margin });
  }
  for (const e of Object.values(st.entities)) {
    if (e.tags.includes("decor") || e.pending) continue;
    if (e.type === "spawn" || e.tags.some((t) => TRACK_TAGS.includes(t))) {
      const b = worldBounds(st, e.id);
      out.push({ kind: "rect", minX: b.min[0] - 2, minZ: b.min[2] - 2, maxX: b.max[0] + 2, maxZ: b.max[2] + 2 });
    }
    const ent = e.anchors["entrance"];
    if (ent && e.parent === null) {
      const b = worldBounds(st, e.id);
      const cx = (b.min[0] + b.max[0]) / 2;
      const cz = (b.min[2] + b.max[2]) / 2;
      // Entrance in world space: anchor positions are entity-local; approximate with the bounds
      // centre plus the anchor offset rotated by the root yaw.
      const q = e.transform.rotation;
      const yaw = Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] * q[1] + q[2] * q[2]));
      const lx = ent.position[0];
      const lz = ent.position[2];
      const wx = e.transform.position[0] + lx * Math.cos(yaw) + lz * Math.sin(yaw);
      const wz = e.transform.position[2] - lx * Math.sin(yaw) + lz * Math.cos(yaw);
      const dx = wx - cx;
      const dz = wz - cz;
      const d = Math.hypot(dx, dz) || 1;
      out.push({ kind: "path", points: [[wx, wz], [wx + (dx / d) * 20, wz + (dz / d) * 20]], halfWidth: 3.5 });
    }
  }
  return out;
}

/** Keep-outs of the parts of these roots (each part's own world box: tight around towers and walls). */
export function partKeepOuts(st: WorldState, rootIds: readonly string[], margin = 0.6): DecorKeepOut[] {
  const roots = new Set(rootIds);
  const out: DecorKeepOut[] = [];
  const underRoot = (id: string): boolean => {
    let cur: string | null = id;
    for (let i = 0; cur && i < 64; i++) {
      if (roots.has(cur)) return true;
      cur = st.entities[cur]?.parent ?? null;
    }
    return false;
  };
  for (const e of Object.values(st.entities)) {
    if (e.tags.includes("decor") || e.pending || e.assets.instancing) continue;
    if (e.type === "group" || e.type === "light" || e.type === "marker" || e.type === "trigger") continue;
    if (!underRoot(e.id)) continue;
    const b = worldBounds(st, e.id);
    if (!(b.max[0] >= b.min[0])) continue;
    out.push({ kind: "rect", minX: b.min[0] - margin, minZ: b.min[2] - margin, maxX: b.max[0] + margin, maxZ: b.max[2] + margin });
  }
  return out;
}

function clearanceRadius(species: DecorSpecies, scale: number): number {
  const info = DECOR_INFO[species];
  const r = info.collider ? Math.max(info.collider.radius, info.radius * 0.45) : info.radius * 0.35;
  return r * scale;
}

// ---------------------------------------------------------------------------------------------
// Writing batches
// ---------------------------------------------------------------------------------------------

export interface SceneryWrite {
  adds: EntityContent[];
  changes: Change[];
  inverse: Change[];
  reads: Read[];
  /** Blobs to commit with the proposal (already stored on the disk). */
  assets: Array<{ hash: string; kind: "model" | "recipe" | "object" | "collision"; bytes: Uint8Array }>;
  newIds: string[];
  instances: number;
}

const same = (a: unknown, b: unknown) => canonicalJson((a ?? null) as never) === canonicalJson((b ?? null) as never);

/**
 * Turn the wanted item lists into entity adds / field sets (with `before` and inverses). Species not
 * in `next` are left alone; an emptied species keeps its (empty) batch so undo can refill it.
 */
export async function writeScenery(disk: WorldDisk, st: WorldState, scenery: Scenery, next: Map<DecorSpecies, DecorItem[]>, o: { biome: DecorBiome; theme: Theme }): Promise<SceneryWrite> {
  const w: SceneryWrite = { adds: [], changes: [], inverse: [], reads: [], assets: [], newIds: [], instances: 0 };
  const put = async (kind: "model" | "recipe" | "object" | "collision", bytes: Uint8Array, mime?: string): Promise<string> => {
    const r = await disk.putBlob(kind, bytes, mime ? { mime } : {});
    if (!w.assets.some((a) => a.hash === r.hash)) w.assets.push({ hash: r.hash, kind, bytes });
    return r.hash;
  };
  if (!scenery.root) {
    const half = 256;
    w.adds.push({
      id: SCENERY_ROOT,
      parent: null,
      group: null,
      type: "group",
      name: `Scenery (${BIOME_KITS[o.biome].label.toLowerCase()})`.slice(0, 80),
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      bounds: { min: [-half, -20, -half], max: [half, 60, half] },
      tags: ["decor", "scenery", "noPick", `biome-${o.biome}`],
      material: DEFAULT_MATERIAL,
      assets: {},
      collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 },
      behaviours: [],
      anchors: {},
    });
    w.newIds.push(SCENERY_ROOT);
  }
  for (const [species, items] of [...next].sort((a, b) => a[0].localeCompare(b[0]))) {
    const info = DECOR_INFO[species];
    const prev = scenery.batches.get(species);
    const existing = prev?.entity ?? null;
    // Keep the batch's model (it may have been rethemed); new batches get the biome/world theme.
    let modelHash = existing?.assets.model as string | undefined;
    let recipeHash = existing?.assets.recipe as string | undefined;
    let bounds: DecorModel["bounds"];
    if (!modelHash || !recipeHash) {
      const m = modelFor(species, o.theme);
      modelHash = await put("model", m.glb, "model/gltf-binary");
      recipeHash = await put("recipe", utf8Encode(canonicalJson(m.recipe as never)), "application/json");
      bounds = m.bounds;
    } else bounds = modelFor(species, o.theme).bounds;
    const docBytes = utf8Encode(`${JSON.stringify(decorInstanceDoc(species, species, modelHash, recipeHash, items))}\n`);
    const instances = await put("object", docBytes, "application/json");
    const col = decorCollision(species, items);
    const collision: EntityContent["collision"] = col ? { shape: { kind: "meshProxy", mesh: (await put("collision", col.bytes)) as never }, mode: "solid", friction: 0.7 } : { shape: { kind: "none" }, mode: "solid", friction: 0.6 };
    const bb = decorBatchBounds({ bounds }, items) ?? { min: [0, -1, 0] as V3, max: [0.01, -0.99, 0.01] as V3 };
    const assets = { model: modelHash as never, recipe: recipeHash as never, instancing: { batch: species, instances: instances as never } };
    const name = `${info.label} (${items.length})`.slice(0, 80);
    w.instances += items.length;
    if (!existing) {
      if (items.length === 0) continue;
      const id = sceneryBatchId(species);
      w.adds.push({
        id,
        parent: SCENERY_ROOT,
        group: null,
        type: info.category === "special" || info.category === "landmark" || info.category === "rock" ? "prop" : "vegetation",
        name,
        transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        bounds: bb,
        tags: ["decor", "instanced", "noPick", species],
        material: DEFAULT_MATERIAL,
        assets,
        collision,
        behaviours: [],
        anchors: {},
      });
      w.newIds.push(id);
      continue;
    }
    const sets: Array<[string, unknown, unknown]> = [
      ["assets", existing.assets, assets],
      ["bounds", existing.bounds, bb],
      ["collision", existing.collision, collision],
      ["name", existing.name, name],
    ];
    let touched = false;
    for (const [field, before, value] of sets) {
      if (same(before, value)) continue;
      touched = true;
      w.changes.push({ op: "set", id: existing.id, field, before: before as never, value: value as never } as Change);
      w.inverse.push({ op: "set", id: existing.id, field, value: before as never } as Change);
    }
    if (touched) w.reads.push({ id: existing.id, field: "geometry", version: existing.fieldVersions.geometry } as Read);
  }
  return w;
}

// ---------------------------------------------------------------------------------------------
// The act tool
// ---------------------------------------------------------------------------------------------

const r1 = (n: number) => Math.round(n * 10) / 10;

export function themeFor(st: WorldState, biome: DecorBiome): Theme {
  const t = st.environment.theme;
  return t && t !== "medieval" ? (t as Theme) : BIOME_KITS[biome].theme;
}

export async function decorateExec(a: ActArgsOf<"decorate">, ctx: ExecCtx): Promise<StepOutput> {
  // Decoration reads and writes the LIVE world (not the job's pinned revision): another piece may
  // have committed a castle a moment ago, and the scenery must stay clear of it.
  const st = ctx.live?.() ?? ctx.view.state;
  const scenery = await loadScenery(ctx.disk, st);
  const biome: DecorBiome = a.biome !== "auto" ? a.biome : (scenery.biome ?? biomeFor(`${ctx.job.prompt}`, st.environment.theme ?? null, st.environment.weather.kind));
  const theme = themeFor(st, biome);
  const area = a.around ? (() => {
    const p = ctx.view.resolvePlace(a.around).position;
    return { x: p[0], z: p[2], radius: a.radius };
  })() : null;
  const label = area ? `around (${r1(area.x)}, ${r1(area.z)})` : "the island";
  const out = emptyOutput("decorate", a.mode === "clear" ? `Clearing scenery ${area ? "here" : "everywhere"}` : `Decorating ${label} (${BIOME_KITS[biome].label.toLowerCase()})`, ctx.head.revision);
  const inArea = (it: DecorItem) => !area || Math.hypot(it[0] - area.x, it[2] - area.z) <= area.radius;
  const next = new Map<DecorSpecies, DecorItem[]>();
  let removed = 0;
  let added = 0;

  if (a.mode === "clear") {
    const cats = new Set(a.categories);
    const only = new Set(a.species);
    for (const [species, b] of scenery.batches) {
      const hit = (only.size === 0 || only.has(species)) && (cats.size === 0 || cats.has(DECOR_INFO[species].category));
      if (!hit) continue;
      const keep = b.items.filter((it) => !inArea(it));
      if (keep.length !== b.items.length) {
        removed += b.items.length - keep.length;
        next.set(species, keep);
      }
    }
    if (removed === 0) throw new ToolError("nothingToClear", area ? "there is no matching scenery in that area" : "this world has no matching scenery", { hint: "check the area (around/radius) or the species/categories filter" });
  } else {
    // Whole-biome fill (no species list) replaces what was there; a species fill adds to it.
    const replace = a.species.length === 0;
    const kept = new Map<DecorSpecies, DecorItem[]>();
    let keptCount = 0;
    for (const [species, b] of scenery.batches) {
      const keep = replace ? b.items.filter((it) => !inArea(it)) : b.items;
      if (keep.length !== b.items.length) removed += b.items.length - keep.length;
      kept.set(species, keep);
      keptCount += keep.length;
    }
    const terrain = ctx.view.terrain;
    const spawns: Array<[number, number]> = [[terrain.landmarks.spawn[0], terrain.landmarks.spawn[2]]];
    for (const e of Object.values(st.entities)) if (e.type === "spawn") spawns.push([e.transform.position[0], e.transform.position[2]]);
    const plan = planDecoration({
      seed: `${ctx.job.worldId}|${area ? `${Math.round(area.x)},${Math.round(area.z)},${Math.round(area.radius)}` : "world"}|${a.species.join(",")}|${a.as ?? ""}|${biome}`,
      heightfield: terrain.heightfield,
      landmarks: terrain.landmarks,
      biome,
      area,
      zones: a.zones,
      forceZone: a.as ?? null,
      density: DENSITY_PRESETS[a.density],
      species: a.species,
      keepOuts: worldKeepOuts(st),
      spawnPoints: spawns,
      maxInstances: Math.max(200, SCENERY_MAX_INSTANCES - keptCount),
    });
    // A species fill keeps clear of what is already there.
    const existing = replace ? [] : [...kept].flatMap(([s, items]) => items.map((it) => [it[0], it[2], clearanceRadius(s, it[4])] as const));
    const clash = (x: number, z: number, r: number) => existing.some(([ex, ez, er]) => (ex - x) ** 2 + (ez - z) ** 2 < (er + r) ** 2);
    for (const [species, items] of Object.entries(plan.items) as Array<[DecorSpecies, DecorItem[]]>) {
      const fresh = existing.length ? items.filter((it) => !clash(it[0], it[2], clearanceRadius(species, it[4]))) : items;
      added += fresh.length;
      next.set(species, [...(kept.get(species) ?? []), ...fresh].slice(0, 2048));
    }
    for (const [species, keep] of kept) if (!next.has(species) && keep.length !== scenery.batches.get(species)!.items.length) next.set(species, keep);
    if (added === 0 && removed === 0) throw new ToolError("nothingToPlace", "nothing could be placed there (water, steep ground, buildings or paths everywhere)", { hint: "pick a larger or drier area, or other zones" });
    out.check = { test: "decorate", pass: true, reason: "placed", metrics: { added, removed, biome, ms: plan.stats.ms, byZone: plan.stats.byZone } };
  }
  const w = await writeScenery(ctx.disk, st, scenery, next, { biome, theme });
  out.adds = w.adds;
  out.changes = w.changes;
  out.inverse = w.inverse;
  out.reads = w.reads;
  out.assets = w.assets.map((x) => ({ hash: x.hash, kind: x.kind }));
  out.rootIds = w.newIds;
  out.baseRevision = ctx.live ? (ctx.liveRevision?.() ?? ctx.head.revision) : ctx.head.revision;
  const centre: V3 = area ? [area.x, ctx.view.groundY(area.x, area.z), area.z] : [0, 0, 0];
  out.anchor = { position: centre, yawDeg: null, rootIds: w.newIds, anchors: {}, bounds: null };
  out.summary = a.mode === "clear" ? `removed ${removed} scenery items ${label}` : `${added} scenery items placed ${label} (${BIOME_KITS[biome].label} biome)${removed ? `, ${removed} replaced` : ""}`;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Yield: builds clear the decoration under them
// ---------------------------------------------------------------------------------------------

/**
 * Changes that remove scenery instances under the given roots' parts, computed on `st` (the live
 * world after the roots committed). Null when nothing is in the way.
 */
export async function sceneryYield(disk: WorldDisk, st: WorldState, rootIds: readonly string[]): Promise<SceneryWrite | null> {
  if (!st.entities[SCENERY_ROOT] || rootIds.length === 0) return null;
  const keepOuts = partKeepOuts(st, rootIds);
  if (keepOuts.length === 0) return null;
  const scenery = await loadScenery(disk, st);
  const next = new Map<DecorSpecies, DecorItem[]>();
  let removed = 0;
  for (const [species, b] of scenery.batches) {
    const keep = b.items.filter((it) => !decorBlocked(it[0], it[2], clearanceRadius(species, it[4]), keepOuts));
    if (keep.length !== b.items.length) {
      removed += b.items.length - keep.length;
      next.set(species, keep);
    }
  }
  if (removed === 0) return null;
  const biome = scenery.biome ?? "temperate";
  return writeScenery(disk, st, scenery, next, { biome, theme: themeFor(st, biome) });
}
