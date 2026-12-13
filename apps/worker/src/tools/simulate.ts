/**
 * simulate: headless gameplay checks on a scene (pinned world + generated recipes + entity files +
 * instance batches) using the shared Rapier physics and character / vehicle controllers of
 * @buildparty/simulation, so a pass here means the same movement code gets through in game.
 *
 *  - bridgeClearance: a walker follows from -> waypoints -> to; fails on a fall (drop) or timeout.
 *  - reachability: grid A* over probed walkable ground, then the walker replays each path.
 *  - trackDriveable: a kart follows the track centre line (pure pursuit) through ordered checkpoints.
 *  - spawnSafe: characters settle at spawn points: free capsule, grounded, dry, no fall.
 *  - entranceUsable: the approach corridor of an anchor is free of blockers and walkable.
 */
import { type BuiltAsset, RaceTrackParams, groundSampler, normaliseRecipe, trackGeometry } from "@buildparty/procgen";
import { type Entity, EntityContent, type TerrainDescriptor, type TerrainEditRecord, createWorldState, quatFromYawDeg, quatRotate, resolveAnchor, worldTransform } from "@buildparty/protocol";
import {
  type CharacterState,
  DEFAULT_CHARACTER_PARAMS,
  KART_DEF,
  type MountState,
  PhysicsWorld,
  type Heightfield,
  applyTerrainEdits,
  buildTerrain,
  computeLandmarks,
  slopeAt,
  clampN,
  createCharacterState,
  createMountState,
  deltaDeg,
  heightAt,
  isInsideTerrain,
  stepCharacter,
  stepMount,
  yawFromDir,
} from "@buildparty/simulation";
import type { z } from "zod";
import { SimulateArgs, SimulateResult, type SceneSchema } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { contentToEntity, type WorldContext } from "../world/world.js";
import { safeBuild } from "./generate-structure.js";
import { r4, r4v } from "./placement.js";
import type { ToolEnv, ToolImpl } from "./types.js";
import { entitiesFromJson, parseJsonFile } from "./validate-asset.js";

type Args = SimulateArgs;
type Result = z.output<typeof SimulateResult>;
type Scene = z.output<typeof SceneSchema>;
type V3 = [number, number, number];
type Q = [number, number, number, number];

const DT = 1 / 30;
const MAX_INSTANCES = 20_000;
const CAPSULE = { radius: DEFAULT_CHARACTER_PARAMS.radius, halfHeight: DEFAULT_CHARACTER_PARAMS.halfHeight };

interface SceneBuild {
  pw: PhysicsWorld;
  state: ReturnType<typeof createWorldState>;
  hf: Heightfield | null;
  recipes: { rootId: string; built: BuiltAsset; position: V3; rotation: Q; kind: string; recipe: Scene["recipes"][number]["recipe"] }[];
  structureIds: Map<string, string[]>;
}

const FLAT_TERRAIN: TerrainDescriptor = { schemaVersion: 1, sizeMetres: 128, resolution: 65, seed: 1, generator: { kind: "flat", version: 1, params: {} }, baked: null, seaLevel: -20 };

function qAxis(axis: readonly number[], deg: number): Q {
  const l = Math.hypot(axis[0]!, axis[1]!, axis[2]!) || 1;
  const h = (deg * Math.PI) / 360;
  const s = Math.sin(h) / l;
  return [axis[0]! * s, axis[1]! * s, axis[2]! * s, Math.cos(h)];
}
function qmul(a: Q, b: Q): Q {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** Part key of a procgen child entity (`<rootId>-<key>` or prefab params.part). */
function partKey(e: EntityContent, rootId: string): string | null {
  const p = e.assets.prefab?.params?.["part"];
  if (typeof p === "string") return p;
  return e.id.startsWith(`${rootId}-`) ? e.id.slice(rootId.length + 1) : null;
}

type PartPose = { position?: number[] };

/**
 * Apply open/closed poses: hinged parts use their behaviour params (axis, openDeg, closedDeg);
 * sliding parts (a portcullis) use the recipe's `extras.partPoses[part][pose].position`.
 */
export function applyPose(e: EntityContent, pose: "open" | "closed", sliding?: Partial<Record<"open" | "closed", PartPose>>): EntityContent {
  const slide = sliding?.[pose]?.position;
  if (Array.isArray(slide) && slide.length === 3 && slide.every((v) => typeof v === "number")) {
    return { ...e, transform: { ...e.transform, position: [slide[0]!, slide[1]!, slide[2]!] }, tags: [...e.tags.filter((t) => t !== "open" && t !== "closed"), pose].slice(0, 16) };
  }
  const b = e.behaviours.find((x) => Array.isArray(x.params["axis"]) && (typeof x.params["closedDeg"] === "number" || typeof x.params["openDeg"] === "number"));
  if (!b) return e;
  const axis = b.params["axis"] as number[];
  const deg = pose === "closed" ? Number(b.params["closedDeg"] ?? 0) : Number(b.params["openDeg"] ?? 0);
  const rot = qmul(qAxis(axis, deg), e.transform.rotation as Q);
  return { ...e, transform: { ...e.transform, rotation: rot }, behaviours: e.behaviours.map((x) => (x === b ? { ...x, params: { ...x.params, state: pose } } : x)) };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The scene's terrain: the world's (mount or inline), with `scene.terrain` applied on top of a
 * mounted world (same descriptor: its edits replay after the world's; different descriptor: it
 * overrides) and `scene.terrainEdits` replayed last. Null when there is no terrain at all.
 */
export function sceneTerrain(world: WorldContext, scene: Pick<Scene, "terrain" | "terrainEdits">): { descriptor: TerrainDescriptor; edits: TerrainEditRecord[]; heightfield: Heightfield; changed: boolean; overridden: boolean } | null {
  let descriptor: TerrainDescriptor | null = world.heightfield ? world.state.terrain.descriptor : null;
  let edits: TerrainEditRecord[] = world.heightfield ? [...world.state.terrain.edits] : [];
  const worldEdits = edits.length;
  let changed = false;
  let overridden = false;
  if (scene.terrain && world.source === "mount") {
    if (descriptor && sameJson(descriptor, scene.terrain.descriptor)) {
      // Inline edits already in the world's list (same editId) are not applied twice, so callers
      // may pass "world edits + pending edits" as well as just the pending ones.
      const known = new Set(edits.map((e) => e.editId));
      const base = edits.reduce((m, e) => Math.max(m, e.seq), -1) + 1;
      const extra = [...scene.terrain.edits].filter((e) => !known.has(e.editId)).sort((a, b) => a.seq - b.seq);
      edits = [...edits, ...extra.map((e, i) => ({ ...e, editId: `${e.editId}`.slice(0, 50) + `_s${i}`, seq: base + i }))];
    } else {
      descriptor = scene.terrain.descriptor;
      edits = [...scene.terrain.edits];
      overridden = true;
    }
    changed = true;
  }
  if (scene.terrainEdits.length) {
    descriptor ??= FLAT_TERRAIN;
    const base = edits.reduce((m, e) => Math.max(m, e.seq), -1) + 1;
    scene.terrainEdits.forEach((c, i) => {
      const edit = "op" in c ? c.edit : c;
      edits.push({ editId: `edit_scene${i}`, seq: base + i, revision: 0, operationId: `op_scene${i}`, author: { userId: "usr_worker", via: "agent" }, edit });
    });
    changed = true;
  }
  if (!descriptor) return null;
  // Start from the world's heights (a mount's are baked: they include committed edits that the
  // manifest does not list) and replay only what the scene added; regenerate when overridden.
  const heightfield = overridden || !world.heightfield ? buildTerrain(descriptor, edits).heightfield : changed ? applyTerrainEdits(world.heightfield, edits.slice(worldEdits)) : world.heightfield;
  return { descriptor, edits, heightfield, changed, overridden };
}

async function buildScene(ctx: ToolContext, scene: Scene, env: ToolEnv): Promise<SceneBuild> {
  const world: WorldContext = await env.world(scene.terrain);
  const terr = sceneTerrain(world, scene);
  const hf = terr?.heightfield ?? null;
  const entities: Entity[] = scene.includeWorld ? Object.values(world.state.entities) : [];
  const meshes = new Map<string, { vertices: Float32Array; indices: Uint32Array }>();
  const recipes: SceneBuild["recipes"] = [];
  const structureIds = new Map<string, string[]>();
  for (let i = 0; i < scene.recipes.length; i++) {
    const r = scene.recipes[i]!;
    const p = r.position;
    const x = p[0], z = p.length === 3 ? p[2]! : p[1]!;
    const y = p.length === 3 ? p[1]! : hf && isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : 0;
    const position: V3 = [x, y, z];
    const rotation = quatFromYawDeg(r.yawDeg) as Q;
    const built = safeBuild(r.recipe, { ...(r.rootId ? { rootId: r.rootId } : { rootId: `scene${i}_${r.recipe.kind}`.slice(0, 64) }), position, rotation, ...(hf ? { terrain: hf } : {}), limits: ctx.limits, lods: false });
    for (const [h, cm] of Object.entries(built.collisionMeshes)) meshes.set(h, { vertices: cm.positions, indices: cm.indices });
    const ids: string[] = [];
    const partPoses = (built.extras["partPoses"] ?? {}) as Record<string, Partial<Record<"open" | "closed", PartPose>>>;
    for (const c of built.entities) {
      const key = partKey(c, built.rootId);
      const pose = key ? r.poses[key] : undefined;
      entities.push(contentToEntity(pose ? applyPose(c, pose, key ? partPoses[key] : undefined) : c));
      ids.push(c.id);
    }
    structureIds.set(built.rootId, ids);
    recipes.push({ rootId: built.rootId, built, position, rotation, kind: built.recipe.kind, recipe: r.recipe });
    await ctx.checkpoint();
  }
  for (const f of scene.entityFiles) {
    for (const raw of entitiesFromJson(parseJsonFile(await ctx.readJobFile(f), f))) {
      const pr = EntityContent.safeParse(raw);
      if (!pr.success) throw new WorkerError("entityTreeInvalid", `${f}: invalid entity (${pr.error.issues[0]?.message ?? "?"})`);
      entities.push(contentToEntity(pr.data));
    }
  }
  let inst = 0;
  for (let fi = 0; fi < scene.instanceFiles.length; fi++) {
    const spec = scene.instanceFiles[fi]!;
    const doc = parseJsonFile(await ctx.readJobFile(spec.path), spec.path) as { items?: unknown };
    if (!Array.isArray(doc.items)) throw new WorkerError("invalidInput", `${spec.path} is not an instance batch`);
    for (const it of doc.items as unknown[]) {
      if (!Array.isArray(it) || it.length !== 5 || !it.every((v) => typeof v === "number" && Number.isFinite(v))) throw new WorkerError("invalidInput", `${spec.path} holds a malformed instance`);
      if (++inst > MAX_INSTANCES) throw new WorkerError("budgetInstances", `scene has more than ${MAX_INSTANCES} instances`);
      const [x, y, z, , s] = it as number[];
      const rad = spec.radius * s!, h = spec.height * s!;
      entities.push(
        contentToEntity({
          id: `inst${fi}-${inst}`,
          parent: null,
          group: null,
          type: "vegetation",
          name: "Instance",
          transform: { position: [x!, y!, z!], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          bounds: { min: [-rad, 0, -rad], max: [rad, h, rad] },
          tags: ["instance"],
          material: { baseColour: "#7FB65A", roughness: 0.8, metalness: 0, opacity: 1 },
          assets: {},
          collision: { shape: { kind: "cylinder", radius: rad, height: h, centre: [0, h / 2, 0] }, mode: "solid", friction: 0.6 },
          behaviours: [],
          anchors: {},
        }),
      );
    }
  }
  const desc = terr ? terr.descriptor : FLAT_TERRAIN;
  const overridden = terr?.overridden ?? false;
  const environment = world.heightfield && !overridden ? world.state.environment : { ...world.state.environment, waterLevel: desc.seaLevel };
  const state = createWorldState({ worldId: "wld_simulate", terrain: desc, environment, entities });
  if (terr) state.terrain.edits = terr.edits;
  let pw: PhysicsWorld;
  try {
    pw = await PhysicsWorld.create({ resolveMesh: (h) => meshes.get(h) ?? world.resolveMesh(h) });
    pw.syncFromWorldState(state);
    if (terr && world.source === "mount" && !overridden && world.features) {
      // physics regenerates from descriptor + listed edits; use the mount's baked heights instead
      const lm = computeLandmarks(terr.heightfield, world.features);
      pw.setTerrain(terr.heightfield, lm.lakeCentre && lm.lakeSurface !== null && lm.lakeRadius !== null ? { centre: [lm.lakeCentre[0], lm.lakeCentre[2]], radius: lm.lakeRadius, level: lm.lakeSurface } : null);
    }
    pw.flush();
  } catch (e) {
    throw new WorkerError("simulationSetupFailed", `physics setup failed: ${(e as Error).message.slice(0, 200)}`);
  }
  return { pw, state, hf: pw.terrain, recipes, structureIds };
}

/** What stopped a walker: the thing in front of it, found by a capsule overlap and rays ahead. */
interface Blocker {
  id: string;
  type: string;
  name: string;
  via: "overlap" | "ray";
  /** Distance ahead (m) for rays, 0 for overlaps. */
  distance: number;
  /** Surface slope of the hit (degrees from horizontal) for rays. */
  slopeDeg: number | null;
}

/** Why a walk ended where it did (always filled; meaningful when not reached). */
export interface WalkDiagnostics {
  /** Where the walker ended (stuck / fell / timed out), or arrived. */
  position: V3;
  /** Index of the waypoint it was heading for (0-based; the last one is the goal). */
  waypoint: number;
  /** Terrain slope under the walker there (degrees), null off the terrain. */
  slopeDeg: number | null;
  /** Steepest terrain slope under the walker along its track (degrees). */
  maxSlopeDeg: number;
  /** Slope of whatever the walker stands on there (terrain or deck; degrees), null when airborne. */
  groundSlopeDeg: number | null;
  /** Target height minus the walker's height at the end (m): large = goal on a ledge / in the air. */
  heightGap: number;
  grounded: boolean;
  sliding: boolean;
  /** The start capsule was free (not inside geometry or terrain). */
  startFree: boolean;
  /** Blocking entity (or `terrain`) ahead of the walker at the end, if any. */
  blockedBy: Blocker | null;
  outcome: "arrived" | "stuck" | "fell" | "timeout";
}

interface WalkResult {
  reached: boolean;
  seconds: number;
  minY: number;
  final: V3;
  distanceLeft: number;
  travelled: number;
  stuck: boolean;
  diag: WalkDiagnostics;
}

const slopeDegOfNormal = (n: readonly number[]) => r4((Math.acos(Math.max(-1, Math.min(1, n[1]!))) * 180) / Math.PI);

/** Probe what is in front of a walker at `p` heading along (dx, dz). */
function blockerAhead(sc: SceneBuild, p: V3, dx: number, dz: number, exclude: readonly string[]): Blocker | null {
  const pw = sc.pw;
  const l = Math.hypot(dx, dz) || 1;
  const ux = dx / l, uz = dz / l;
  const describe = (id: string, via: Blocker["via"], distance: number, slopeDeg: number | null): Blocker => {
    const e = sc.state.entities[id];
    return { id, type: id === "terrain" || !e ? (id === "terrain" ? "terrain" : "static") : e.type, name: e?.name ?? id, via, distance: r4(distance), slopeDeg };
  };
  // capsule slightly ahead, lifted by a step so standing ground does not count
  const ids = pw.overlapShape({ kind: "capsule", radius: CAPSULE.radius + 0.05, halfHeight: CAPSULE.halfHeight }, [p[0] + ux * 0.35, p[1] + DEFAULT_CHARACTER_PARAMS.stepHeight + CAPSULE.halfHeight + CAPSULE.radius + 0.02, p[2] + uz * 0.35], [0, 0, 0, 1], { excludeIds: exclude });
  if (ids.length) return describe([...ids].sort()[0]!, "overlap", 0, null);
  let best: Blocker | null = null;
  for (const h of [0.15, 0.45, 1.0, 1.6]) {
    const hit = pw.raycast([p[0], p[1] + h, p[2]], [ux, 0, uz], 1.2, { excludeIds: exclude });
    if (!hit) continue;
    const slope = slopeDegOfNormal(hit.normal);
    // a walkable ramp ahead is not a blocker
    if (slope <= DEFAULT_CHARACTER_PARAMS.maxSlopeDeg) continue;
    if (!best || hit.distance < best.distance) best = describe(hit.kind === "terrain" ? "terrain" : hit.id, "ray", hit.distance, slope);
  }
  return best;
}

/** Walk a character through waypoints with the game's controller (auto-jump when blocked). */
async function walk(ctx: ToolContext, sc: SceneBuild, start: V3, points: V3[], arrive: number, maxSeconds: number, reach?: number): Promise<WalkResult> {
  const pw = sc.pw;
  const terrainSlope = (p: readonly number[]) => (sc.hf && isInsideTerrain(sc.hf, p[0]!, p[2]!) ? r4(slopeAt(sc.hf, p[0]!, p[2]!)) : null);
  const startFree = pw.isCapsuleFree(start, CAPSULE);
  let s: CharacterState = createCharacterState(start, points[0] ? yawFromDir(points[0][0] - start[0], points[0][2] - start[2]) : 0);
  let wp = 0;
  let t = 0;
  let minY = start[1];
  let travelled = 0;
  let lastProgress = 0;
  let best = Infinity;
  let maxSlope = 0;
  let outcome: WalkDiagnostics["outcome"] = "timeout";
  const diagnose = (target: V3, kind: WalkDiagnostics["outcome"]): WalkDiagnostics => {
    const p = s.position;
    const down = pw.raycast([p[0], p[1] + 0.3, p[2]], [0, -1, 0], 1.0);
    return {
      position: r4v([...p] as V3),
      waypoint: wp,
      slopeDeg: terrainSlope(p),
      maxSlopeDeg: r4(maxSlope),
      groundSlopeDeg: down ? slopeDegOfNormal(down.normal) : null,
      heightGap: r4(target[1] - p[1]),
      grounded: s.grounded,
      sliding: s.sliding,
      startFree,
      blockedBy: kind === "arrived" ? null : blockerAhead(sc, [p[0], p[1], p[2]], target[0] - p[0], target[2] - p[2], []),
      outcome: kind,
    };
  };
  const steps = Math.ceil(maxSeconds / DT);
  for (let i = 0; i < steps; i++) {
    if (i % 60 === 0) await ctx.checkpoint();
    const target = points[wp]!;
    const dx = target[0] - s.position[0], dz = target[2] - s.position[2];
    const d = Math.hypot(dx, dz);
    const last = wp === points.length - 1;
    const goal = last ? (reach ?? arrive) : Math.max(arrive, 1.2);
    if (d <= goal && (!last || reach !== undefined || Math.abs(target[1] - s.position[1]) < 2)) {
      if (last) return { reached: true, seconds: r4(t), minY: r4(minY), final: r4v([...s.position] as V3), distanceLeft: r4(d), travelled: r4(travelled), stuck: false, diag: diagnose(target, "arrived") };
      wp++;
      best = Infinity;
      lastProgress = t;
      continue;
    }
    if (d < best - 0.05) {
      best = d;
      lastProgress = t;
    }
    const blocked = t - lastProgress > 0.6;
    const prev = s.position;
    s = stepCharacter(pw, s, { move: [0, 1], yawDeg: yawFromDir(dx, dz), jump: blocked && s.grounded && i % 20 === 0, sprint: false, flyUp: false, flyDown: false }, DT);
    pw.step();
    travelled += Math.hypot(s.position[0] - prev[0], s.position[2] - prev[2]);
    minY = Math.min(minY, s.position[1]);
    if (s.grounded) maxSlope = Math.max(maxSlope, terrainSlope(s.position) ?? 0);
    t += DT;
    if (t - lastProgress > 6) {
      outcome = "stuck";
      break;
    }
    if (s.position[1] < pw.killPlaneY) {
      outcome = "fell";
      break;
    }
  }
  const tg = points[points.length - 1]!;
  return { reached: false, seconds: r4(t), minY: r4(minY), final: r4v([...s.position] as V3), distanceLeft: r4(Math.hypot(tg[0] - s.position[0], tg[2] - s.position[2])), travelled: r4(travelled), stuck: outcome === "stuck", diag: diagnose(points[wp] ?? tg, outcome) };
}

/** Flat walker diagnostics for `metrics` (numbers / strings only). */
function walkMetrics(w: WalkResult, prefix = ""): Record<string, number | boolean | string | null> {
  const d = w.diag;
  return {
    [`${prefix}endX`]: d.position[0],
    [`${prefix}endY`]: d.position[1],
    [`${prefix}endZ`]: d.position[2],
    [`${prefix}endSlopeDeg`]: d.slopeDeg,
    [`${prefix}maxSlopeDeg`]: d.maxSlopeDeg,
    [`${prefix}heightGap`]: d.heightGap,
    [`${prefix}blockedBy`]: d.blockedBy?.id ?? null,
    [`${prefix}blockedByType`]: d.blockedBy?.type ?? null,
    [`${prefix}outcome`]: d.outcome,
    [`${prefix}startFree`]: d.startFree,
  };
}

/** One-line explanation of where and why a walker stopped. */
function walkWhy(w: WalkResult): string {
  const d = w.diag;
  const at = `at (${r4(d.position[0])}, ${r4(d.position[1])}, ${r4(d.position[2])})`;
  const parts = [`${d.outcome} ${at}`];
  if (d.slopeDeg !== null) parts.push(`slope ${Math.round(d.slopeDeg)} deg`);
  if (d.blockedBy) parts.push(`blocked by ${d.blockedBy.id} (${d.blockedBy.type})`);
  if (Math.abs(d.heightGap) >= 2) parts.push(`goal ${r4(d.heightGap)} m ${d.heightGap > 0 ? "above" : "below"}`);
  if (!d.startFree) parts.push("start inside geometry");
  return parts.join(", ");
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

async function bridgeClearance(ctx: ToolContext, a: Extract<Args, { test: "bridgeClearance" }>, sc: SceneBuild): Promise<Result> {
  const route = [...a.waypoints, a.to] as V3[];
  const w = await walk(ctx, sc, a.from as V3, route, a.arriveRadius, a.maxSeconds);
  const floor = Math.min(a.from[1], a.to[1]);
  const drop = r4(Math.max(0, floor - w.minY));
  const fell = drop > a.maxDrop;
  const pass = w.reached && !fell;
  const why = walkWhy(w);
  const reason = (pass ? `crossed in ${w.seconds}s; lowest point ${drop} m below the route` : fell ? `walker dropped ${drop} m below the route (> ${a.maxDrop}): no continuous deck; ${why}` : w.stuck ? `walker got stuck ${w.distanceLeft} m short: ${why}` : `did not arrive within ${a.maxSeconds}s (${w.distanceLeft} m short): ${why}`).slice(0, 300);
  return { test: "bridgeClearance", pass, reason, metrics: { seconds: w.seconds, maxDrop: drop, minY: w.minY, distanceLeft: w.distanceLeft, travelled: w.travelled, stuck: w.stuck, ...walkMetrics(w) }, details: { final: w.final, walk: w.diag } };
}

function targetsOf(a: Extract<Args, { test: "reachability" }>, sc: SceneBuild): { id: string; position: V3 }[] {
  if (a.targets) return a.targets.map((t, i) => ({ id: t.id ?? `target${i}`, position: t.position as V3 }));
  const out: { id: string; position: V3 }[] = [];
  for (const id of Object.keys(sc.state.entities).sort()) {
    const e = sc.state.entities[id]!;
    if (a.targetTypes.includes(e.type) || e.tags.some((t) => a.targetTags.includes(t))) {
      const p = worldTransform(sc.state, id).position;
      out.push({ id, position: [p[0], p[1], p[2]] });
    }
    if (out.length >= 64) break;
  }
  return out;
}

async function reachability(ctx: ToolContext, a: Extract<Args, { test: "reachability" }>, sc: SceneBuild): Promise<Result> {
  const pw = sc.pw;
  const spawn = (a.spawn ?? pw.spawnPoint) as V3;
  const targets = targetsOf(a, sc);
  if (targets.length === 0) return { test: "reachability", pass: false, reason: "no targets found (give targets or put collectibles/chests in the scene)", metrics: { targets: 0, reachable: 0 }, details: [] };
  const step = a.gridStep;
  const R = Math.ceil(a.maxRadius / step);
  const cache = new Map<number, number | null>();
  const key = (i: number, j: number) => (i + R) * (2 * R + 1) + (j + R);
  const groundAt = (i: number, j: number, nearY: number): number | null => {
    const k = key(i, j);
    if (cache.has(k)) return cache.get(k)!;
    const x = spawn[0] + i * step, z = spawn[2] + j * step;
    let y: number | null = null;
    const hit = pw.raycast([x, nearY + 4, z], [0, -1, 0], 40);
    if (hit && hit.normal[1] > 0.6 && pw.isCapsuleFree([x, hit.point[1] + 0.05, z], CAPSULE) && !pw.isUnsafe([x, hit.point[1] + 0.05, z])) y = hit.point[1];
    cache.set(k, y);
    return y;
  };
  const details: unknown[] = [];
  let reachable = 0;
  let firstFail: WalkResult | null = null;
  for (const tg of targets) {
    await ctx.checkpoint();
    // A* on the grid.
    const start = groundAt(0, 0, spawn[1]);
    const ti = Math.round((tg.position[0] - spawn[0]) / step), tj = Math.round((tg.position[2] - spawn[2]) / step);
    let found: [number, number][] | null = null;
    if (start !== null && Math.abs(ti) <= R && Math.abs(tj) <= R) {
      const open: { k: number; i: number; j: number; g: number; f: number }[] = [{ k: key(0, 0), i: 0, j: 0, g: 0, f: Math.hypot(ti, tj) }];
      const came = new Map<number, number>();
      const gScore = new Map<number, number>([[key(0, 0), 0]]);
      const yOf = new Map<number, number>([[key(0, 0), start]]);
      const reachCells = a.reach / step;
      let expanded = 0;
      while (open.length && expanded < 200_000) {
        let bi = 0;
        for (let q = 1; q < open.length; q++) if (open[q]!.f < open[bi]!.f) bi = q;
        const cur = open.splice(bi, 1)[0]!;
        if (cur.g > gScore.get(cur.k)! + 1e-9) continue;
        expanded++;
        if (expanded % 2000 === 0) await ctx.checkpoint();
        const cy = yOf.get(cur.k)!;
        if (Math.hypot(cur.i - ti, cur.j - tj) <= reachCells && Math.abs(cy - tg.position[1]) < 2.5) {
          const path: [number, number][] = [];
          let k: number | undefined = cur.k;
          while (k !== undefined) {
            const i = Math.floor(k / (2 * R + 1)) - R, j = (k % (2 * R + 1)) - R;
            path.push([i, j]);
            k = came.get(k);
          }
          found = path.reverse();
          break;
        }
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
          const ni = cur.i + di, nj = cur.j + dj;
          if (Math.abs(ni) > R || Math.abs(nj) > R) continue;
          const ny = groundAt(ni, nj, cy);
          if (ny === null || ny - cy > 0.9 || cy - ny > 3) continue;
          const nk = key(ni, nj);
          const g = cur.g + Math.hypot(di, dj) * (1 + Math.max(0, ny - cy));
          if (g < (gScore.get(nk) ?? Infinity)) {
            gScore.set(nk, g);
            yOf.set(nk, ny);
            came.set(nk, cur.k);
            open.push({ k: nk, i: ni, j: nj, g, f: g + Math.hypot(ni - ti, nj - tj) });
          }
        }
      }
    }
    let ok = found !== null;
    let sim: WalkResult | null = null;
    if (found && a.simulate) {
      const pts: V3[] = [];
      for (let q = 2; q < found.length; q += 2) pts.push([spawn[0] + found[q]![0] * step, 0, spawn[2] + found[q]![1] * step]);
      pts.push(tg.position);
      sim = await walk(ctx, sc, [spawn[0], start! + 0.05, spawn[2]], pts, 0.9, a.maxSecondsPerTarget, a.reach);
      ok = sim.reached;
    }
    if (ok) reachable++;
    if (!ok && sim && !firstFail) firstFail = sim;
    details.push({ id: tg.id, position: r4v([...tg.position]), pathFound: found !== null, pathCells: found?.length ?? 0, reachable: ok, ...(sim ? { seconds: sim.seconds, distanceLeft: sim.distanceLeft, walk: sim.diag } : {}) });
  }
  const pass = reachable === targets.length;
  const reason = pass ? `all ${targets.length} targets reachable from spawn` : `${targets.length - reachable} of ${targets.length} targets unreachable${firstFail ? `; first walker ${walkWhy(firstFail)}` : ""}`;
  return { test: "reachability", pass, reason: reason.slice(0, 300), metrics: { targets: targets.length, reachable, spawnX: r4(spawn[0]), spawnZ: r4(spawn[2]), ...(firstFail ? walkMetrics(firstFail) : {}) }, details };
}

async function trackDriveable(ctx: ToolContext, a: Extract<Args, { test: "trackDriveable" }>, sc: SceneBuild): Promise<Result> {
  const tr = a.trackId ? sc.recipes.find((r) => r.rootId === a.trackId) : sc.recipes.find((r) => r.kind === "race-track");
  if (!tr) throw new WorkerError("simulationSetupFailed", "no race-track recipe in the scene", { hint: "add the track recipe to scene.recipes" });
  const n = normaliseRecipe(tr.recipe);
  const params = RaceTrackParams.parse(n.params);
  const local = trackGeometry(params, n.seed, groundSampler({ ...(sc.hf ? { terrain: sc.hf } : {}), position: tr.position })).path;
  const path: V3[] = local.map((p) => {
    const q = quatRotate(tr.rotation, p as V3);
    return [q[0] + tr.position[0], q[1] + tr.position[1], q[2] + tr.position[2]];
  });
  const ids = sc.structureIds.get(tr.rootId) ?? [];
  const cps = new Map<string, number>();
  let total = 0;
  for (const id of ids) {
    const e = sc.state.entities[id]!;
    const b = e.behaviours.find((x) => x.key === "checkpoint" || typeof x.params["index"] === "number");
    if (e.type === "checkpoint" && b && typeof b.params["index"] === "number") {
      cps.set(id, b.params["index"] as number);
      total = Math.max(total, Number(b.params["total"] ?? 0), (b.params["index"] as number) + 1);
    }
  }
  if (total < 2) throw new WorkerError("simulationSetupFailed", "track has no ordered checkpoints");
  const grid = ids.map((id) => resolveAnchor(sc.state, id, `start${a.startSlot}`)).find((x) => x !== null);
  if (!grid) throw new WorkerError("simulationSetupFailed", `track has no start${a.startSlot} anchor`);
  const f = quatRotate(grid.rotation, [0, 0, 1]);
  let s: MountState = createMountState(KART_DEF, [grid.position[0], grid.position[1] + 0.3, grid.position[2]], yawFromDir(f[0], f[2]));
  const size = { radius: KART_DEF.radius, halfHeight: KART_DEF.halfHeight + 0.3 };
  let next = 1 % total;
  let lap = 0;
  const lapTimes: number[] = [];
  let lapStart = 0;
  let t = 0;
  let hits = 0;
  let maxOff = 0;
  let idx = 0;
  let dist = 0;
  let slowFor = 0;
  let failure = "";
  const minPathY = Math.min(...path.map((p) => p[1]));
  const steps = Math.ceil(a.maxSeconds / DT);
  for (let i = 0; i < steps && lap < a.laps; i++) {
    if (i % 60 === 0) {
      await ctx.checkpoint();
      ctx.progress("Driving track", Math.min(lap * total + hits % total, a.laps * total), a.laps * total);
    }
    // nearest path point (local search)
    let bestD = Infinity;
    for (let k = -8; k <= 24; k++) {
      const j = (idx + k + path.length) % path.length;
      const p = path[j]!;
      const d = Math.hypot(p[0] - s.position[0], p[2] - s.position[2]);
      if (d < bestD) {
        bestD = d;
        idx = j;
      }
    }
    maxOff = Math.max(maxOff, bestD);
    const look = Math.max(6, Math.abs(s.speed) * 0.6);
    let j = idx, acc = 0;
    while (acc < look) {
      const p0 = path[j]!, p1 = path[(j + 1) % path.length]!;
      acc += Math.hypot(p1[0] - p0[0], p1[2] - p0[2]);
      j = (j + 1) % path.length;
    }
    const tg = path[j]!;
    const err = deltaDeg(s.yaw, yawFromDir(tg[0] - s.position[0], tg[2] - s.position[2]));
    const steer = clampN(-err / 25, -1, 1);
    const throttle = Math.abs(err) > 35 ? 0.45 : 1;
    const prev = s.position;
    s = stepMount(sc.pw, KART_DEF, s, { move: [steer, throttle], yawDeg: s.yaw, jump: false, sprint: false, flyUp: false, flyDown: false }, DT);
    sc.pw.step();
    dist += Math.hypot(s.position[0] - prev[0], s.position[2] - prev[2]);
    t += DT;
    for (const id of sc.pw.triggersAtCapsule(s.position, size)) {
      const ci = cps.get(id);
      if (ci === undefined || ci !== next) continue;
      hits++;
      if (ci === 0) {
        lap++;
        lapTimes.push(r4(t - lapStart));
        lapStart = t;
      }
      next = (next + 1) % total;
    }
    slowFor = Math.abs(s.speed) < 0.5 ? slowFor + DT : 0;
    if (slowFor > 5) {
      failure = `kart stuck at checkpoint ${next} after ${r4(t)}s`;
      break;
    }
    if (s.position[1] < minPathY - 8 || s.position[1] < sc.pw.killPlaneY) {
      failure = `kart fell off the track after ${r4(t)}s`;
      break;
    }
  }
  const pass = lap >= a.laps;
  if (!pass && !failure) failure = `lap not completed within ${a.maxSeconds}s (next checkpoint ${next} of ${total})`;
  return {
    test: "trackDriveable",
    pass,
    reason: pass ? `completed ${a.laps} lap(s) in ${r4(lapTimes.reduce((x, y) => x + y, 0))}s` : failure,
    metrics: { laps: lap, checkpointsHit: hits, checkpoints: total, seconds: r4(t), distance: r4(dist), avgSpeed: t > 0 ? r4(dist / t) : 0, maxOffCentre: r4(maxOff), trackWidth: params.width },
    details: { lapTimes, trackId: tr.rootId, pathPoints: path.length },
  };
}

async function spawnSafe(ctx: ToolContext, a: Extract<Args, { test: "spawnSafe" }>, sc: SceneBuild): Promise<Result> {
  const pw = sc.pw;
  let points = (a.points ?? []) as V3[];
  if (!a.points) {
    for (const id of Object.keys(sc.state.entities).sort()) {
      const e = sc.state.entities[id]!;
      if (e.type === "spawn") {
        const p = worldTransform(sc.state, id).position;
        points.push([p[0], p[1], p[2]]);
      }
      for (const an of Object.keys(e.anchors)) if (/^start\d+$/.test(an) || an === "spawn") {
        const r = resolveAnchor(sc.state, id, an);
        if (r) points.push([r.position[0], r.position[1], r.position[2]]);
      }
      if (points.length >= 64) break;
    }
    if (points.length === 0) points = [[...pw.spawnPoint] as V3];
  }
  const details: unknown[] = [];
  let ok = 0;
  for (const p of points.slice(0, 64)) {
    await ctx.checkpoint();
    const free = pw.isCapsuleFree(p, CAPSULE);
    let s = createCharacterState(p);
    let minY = p[1];
    for (let t = 0; t < a.settleSeconds; t += DT) {
      s = stepCharacter(pw, s, { move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false }, DT);
      pw.step();
      minY = Math.min(minY, s.position[1]);
    }
    const drop = r4(p[1] - minY);
    const unsafe = pw.isUnsafe(s.position);
    const good = free && s.grounded && !s.swimming && !s.sliding && drop < 1.5 && !unsafe;
    if (good) ok++;
    details.push({ point: r4v([...p]), safe: good, capsuleFree: free, grounded: s.grounded, swimming: s.swimming, sliding: s.sliding, drop, settled: r4v([...s.position]) });
  }
  const n = Math.min(points.length, 64);
  return { test: "spawnSafe", pass: ok === n, reason: ok === n ? `all ${n} spawn point(s) safe` : `${n - ok} of ${n} spawn point(s) unsafe`, metrics: { points: n, safe: ok }, details };
}

async function entranceUsable(ctx: ToolContext, a: Extract<Args, { test: "entranceUsable" }>, sc: SceneBuild): Promise<Result> {
  const pw = sc.pw;
  const id = a.structureId ?? sc.recipes[0]?.rootId;
  if (!id || !sc.state.entities[id]) throw new WorkerError("simulationSetupFailed", "no structure for entranceUsable (give structureId or a scene recipe)");
  const an = resolveAnchor(sc.state, id, a.anchor);
  if (!an) throw new WorkerError("simulationSetupFailed", `${id} has no anchor '${a.anchor}'`);
  const f = quatRotate(an.rotation, [0, 0, 1]);
  const fl = Math.hypot(f[0], f[2]) || 1;
  const dir: [number, number] = [f[0] / fl, f[2] / fl];
  const right: [number, number] = [dir[1], -dir[0]];
  const own = new Set(sc.structureIds.get(id) ?? [id]);
  const exclude = [...own];
  const blockers = new Map<string, number>();
  let samples = 0, blocked = 0;
  const size = { radius: 0.35, halfHeight: CAPSULE.halfHeight };
  for (let d = 1; d <= a.length; d += 1) {
    await ctx.checkpoint();
    for (let w = -a.halfWidth + 0.35; w <= a.halfWidth - 0.35 + 1e-9; w += 0.5) {
      const x = an.position[0] + dir[0] * d + right[0] * w, z = an.position[2] + dir[1] * d + right[1] * w;
      const hit = pw.raycast([x, an.position[1] + 30, z], [0, -1, 0], 80, { excludeIds: exclude });
      const y = hit && hit.kind === "terrain" ? hit.point[1] : hf(sc, x, z) ?? an.position[1];
      samples++;
      const ids = pw.overlapShape({ kind: "capsule", radius: size.radius, halfHeight: size.halfHeight }, [x, y + size.halfHeight + size.radius + 0.05, z], [0, 0, 0, 1], { excludeIds: exclude });
      if (ids.length) {
        blocked++;
        for (const b of ids) blockers.set(b, (blockers.get(b) ?? 0) + 1);
      }
    }
  }
  // Walk from the far end of the corridor to the anchor.
  const far: V3 = [an.position[0] + dir[0] * a.length, 0, an.position[2] + dir[1] * a.length];
  const fy = hf(sc, far[0], far[2]);
  far[1] = (fy ?? an.position[1]) + 0.05;
  const anchorPt: V3 = [an.position[0], an.position[1], an.position[2]];
  const wk = await walk(ctx, sc, far, [anchorPt], 1.5, Math.max(20, a.length / 1.5));
  // ... and on through the gate into the structure (its own parts collide).
  const has = (nm: string) => resolveAnchor(sc.state, id, nm) !== null;
  const names = a.through === "none" ? [] : a.through === "auto" ? [has("gateInside") ? "gateInside" : "inside", "courtyard"] : a.through;
  const through: { name: string; position: V3 }[] = [];
  for (const nm of names) {
    if (nm === a.anchor) continue;
    const r = resolveAnchor(sc.state, id, nm);
    if (r) through.push({ name: nm, position: [r.position[0], r.position[1], r.position[2]] });
    else if (a.through !== "auto") throw new WorkerError("simulationSetupFailed", `${id} has no anchor '${nm}'`);
  }
  let inner: WalkResult | null = null;
  if (wk.reached && through.length) {
    const from: V3 = [wk.final[0], wk.final[1] + 0.02, wk.final[2]];
    const legs = through.map((x) => x.position);
    const dist = legs.reduce((acc, p, i) => acc + Math.hypot(p[0] - (i ? legs[i - 1]![0] : from[0]), p[2] - (i ? legs[i - 1]![2] : from[2])), 0);
    inner = await walk(ctx, sc, from, legs, 1.2, Math.max(20, dist / 1.2));
  }
  const list = [...blockers.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 20).map(([bid, n]) => {
    const e = sc.state.entities[bid];
    const p = e ? worldTransform(sc.state, bid).position : null;
    return { id: bid, name: e?.name ?? bid, type: e?.type ?? "static", samples: n, position: p ? r4v([...p]) : null };
  });
  const entered = inner === null ? true : inner.reached;
  const pass = blocked === 0 && wk.reached && entered;
  const goal = through.length ? through[through.length - 1]!.name : a.anchor;
  const reason = pass
    ? `approach corridor (${a.length} m x ${2 * a.halfWidth} m) is clear and walkable${through.length ? `; walked through to the ${goal}` : ""}`
    : blocked > 0
      ? `${blockers.size} blocker(s) in the approach corridor (${blocked} of ${samples} samples blocked)${wk.reached ? "" : `; walker ${walkWhy(wk)}`}`
      : !wk.reached
        ? `corridor is clear but the walker could not reach the ${a.anchor} (${wk.distanceLeft} m short): ${walkWhy(wk)}`
        : `reached the ${a.anchor} but could not get through to the ${through[inner!.diag.waypoint]?.name ?? goal}: ${walkWhy(inner!)}`;
  const shown = !wk.reached || inner === null ? wk : inner;
  return {
    test: "entranceUsable",
    pass,
    reason: reason.slice(0, 300),
    metrics: {
      samples,
      blockedSamples: blocked,
      blockers: blockers.size,
      walked: wk.reached,
      walkSeconds: wk.seconds,
      entered: inner === null ? null : inner.reached,
      anchorX: r4(an.position[0]),
      anchorZ: r4(an.position[2]),
      ...walkMetrics(shown),
    },
    details: {
      corridor: { from: [r4(an.position[0]), r4(an.position[2])], to: [r4(far[0]), r4(far[2])], halfWidth: a.halfWidth },
      blockers: list,
      walk: wk.diag,
      through: through.map((x) => ({ name: x.name, position: r4v([...x.position]) })),
      ...(inner ? { inner: inner.diag } : {}),
    },
  };
}

function hf(sc: SceneBuild, x: number, z: number): number | null {
  return sc.hf && isInsideTerrain(sc.hf, x, z) ? heightAt(sc.hf, x, z) : null;
}

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  return ctx.step("simulate", `Simulating ${a.test}`, async () => {
    ctx.progress(`Simulating ${a.test}`, 0, 2);
    const sc = await buildScene(ctx, a.scene, env);
    ctx.progress(`Simulating ${a.test}`, 1, 2);
    try {
      switch (a.test) {
        case "bridgeClearance":
          return await bridgeClearance(ctx, a, sc);
        case "reachability":
          return await reachability(ctx, a, sc);
        case "trackDriveable":
          return await trackDriveable(ctx, a, sc);
        case "spawnSafe":
          return await spawnSafe(ctx, a, sc);
        case "entranceUsable":
          return await entranceUsable(ctx, a, sc);
      }
    } finally {
      ctx.progress(`Simulating ${a.test}`, 2, 2);
      sc.pw.dispose();
    }
  });
}

export const simulateTool: ToolImpl<Args, Result> = {
  name: "simulate",
  version: 1,
  args: SimulateArgs as unknown as z.ZodType<Args>,
  result: SimulateResult as unknown as z.ZodType<Result>,
  run,
};

