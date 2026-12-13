/**
 * Paths and race tracks. Paths are ribbons draped on the heightfield; race tracks are closed
 * Catmull-Rom loops with banking, kerbs, a chequered start line, start-grid anchors, ordered
 * checkpoint trigger entities and barrier walls with mesh-proxy colliders. `floating` lifts the
 * track into the sky as a glowing slab.
 */
import { z } from "zod";
import { createRng, derive } from "@buildparty/simulation";
import { qClean, qYaw } from "../mesh/matrix.js";
import { boxC, catmullRom, cylinder, resample, sphere } from "../mesh/primitives.js";
import type { V3 } from "../mesh/types.js";
import { cos, sin, TAU, clamp, hypot } from "../util/dmath.js";
import { behaviour, boxCollision } from "./common.js";
import { defineRecipe, GroundPoint } from "./define.js";
import { Mats } from "./kit.js";
import { Theme as ThemeSchema, glowing, matte, palette, shiny } from "./palette.js";
import { groundSampler, ribbonEdges, ribbonMesh, sideAt } from "./ribbon.js";
import type { AssetSpec, PartSpec } from "./types.js";
import { yawOf } from "./vec.js";

// ------------------------------------------------------------------------------------------------
// Path
// ------------------------------------------------------------------------------------------------

export const PathParams = z.strictObject({
  /** Control points (x, z) in the root's frame; the path is a smooth spline through them. */
  points: z.array(GroundPoint).min(2).max(64).default([[-12, 0], [-4, 5], [5, -3], [14, 2]]),
  width: z.number().min(0.5).max(20).default(2.6),
  surface: z.enum(["dirt", "cobble", "sand", "plank", "metal"]).default("dirt"),
  closed: z.boolean().default(false),
  edging: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});

export const pathRecipe = defineRecipe({
  kind: "path",
  version: 1,
  title: "Path / road",
  description: "Smooth path or road through control points, draped on the terrain with a skirt so it never floats or gaps; optional stone edging.",
  tags: ["path", "road", "trail", "street", "walkway"],
  budgetClass: "terrain",
  params: PathParams,
  build: (p, seed, ctx): AssetSpec => {
    const pal = palette(p.theme);
    const surf = { dirt: pal.dirt, cobble: pal.stone, sand: pal.sand, plank: pal.wood, metal: pal.metal }[p.surface];
    const M = new Mats({ path: matte("floorColour", surf), edge: matte("trimColour", pal.stoneShade) });
    const g = groundSampler(ctx);
    const ctrl: V3[] = p.points.map((q) => [q[0], g ? g(q[0], q[1]) : 0, q[1]]);
    const path = resample(catmullRom(ctrl, 8, p.closed), Math.max(1, p.width * 0.75), p.closed);
    const ground = g ?? (() => 0);
    return {
      root: {
        name: "Path",
        type: "terrainFeature",
        mesh: (b) => {
          M.use(b, "path");
          const tone = p.surface === "cobble" || p.surface === "plank" ? (i: number) => (i % 2 ? 1 : 0.88) : undefined;
          ribbonMesh(b, path, p.width, { closed: p.closed, drape: ground, lift: 0.07, skirt: 0.3, ...(tone ? { tone } : {}) });
          if (p.edging) {
            M.use(b, "edge");
            for (const sgn of [1, -1]) {
              ribbonMesh(b, path, 0.3, { closed: p.closed, drape: ground, lift: 0.14, skirt: 0.35, span: sgn > 0 ? [p.width / 2, p.width / 2 + 0.3] : [-p.width / 2 - 0.3, -p.width / 2] });
            }
          }
        },
        gradient: false,
        collision: "none",
        tags: ["path", p.surface],
      },
      parts: [],
      extras: { length: Math.round(pathLength(path, p.closed) * 100) / 100 },
    };
    void seed;
  },
  examples: { trail: {}, cobble: { surface: "cobble", width: 3.5 }, loop: { closed: true, points: [[-10, -10], [10, -10], [12, 8], [-8, 10]], surface: "sand" } },
});

export function pathLength(path: readonly V3[], closed: boolean): number {
  let l = 0;
  const n = path.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = path[i]!, c = path[(i + 1) % n]!;
    l += hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
  }
  return l;
}

// ------------------------------------------------------------------------------------------------
// Race track
// ------------------------------------------------------------------------------------------------

export const RaceTrackParams = z.strictObject({
  /** Optional control points (x, z); otherwise a seeded loop of `size` radius. */
  points: z.array(GroundPoint).min(4).max(48).optional(),
  size: z.number().min(20).max(400).default(55),
  width: z.number().min(6).max(30).default(11),
  /** Height variation of the generated loop (m). */
  hills: z.number().min(0).max(30).default(2),
  /** Banking strength 0..1 (slope across the track on bends). */
  banking: z.number().min(0).max(1).default(0.6),
  startSlots: z.number().int().min(1).max(16).default(8),
  checkpoints: z.number().int().min(2).max(32).default(6),
  barriers: z.boolean().default(true),
  floating: z.boolean().default(false),
  /** Floating altitude (m). */
  altitude: z.number().min(2).max(300).default(18),
  theme: ThemeSchema.default("medieval"),
});

type TrackP = z.output<typeof RaceTrackParams>;

interface TrackGeo {
  path: V3[];
  bank: number[];
  turn: number[];
  length: number;
  /** Cumulative distance at each point. */
  dist: number[];
}

export function trackGeometry(p: TrackP, seed: number, ground?: (x: number, z: number) => number): TrackGeo {
  const rng = createRng(derive(seed, "track"));
  let ctrl: V3[];
  if (p.points) ctrl = p.points.map((q) => [q[0], 0, q[1]]);
  else {
    const n = 9;
    ctrl = [];
    for (let i = 0; i < n; i++) {
      const a = (TAU * i) / n;
      const r = p.size * (0.62 + rng.float() * 0.45);
      ctrl.push([r * cos(a) * 1.25, p.hills * rng.float(), r * sin(a) * 0.85]);
    }
  }
  let path = resample(catmullRom(ctrl, 10, true), 3, true);
  // smooth heights
  for (let pass = 0; pass < 3; pass++) path = path.map((q, i) => [q[0], (path[(i - 1 + path.length) % path.length]![1] + q[1] * 2 + path[(i + 1) % path.length]![1]) / 4, q[2]]);
  const base = p.floating ? p.altitude : 0;
  path = path.map((q) => [q[0], q[1] + base + (ground && !p.floating ? ground(q[0], q[2]) + 0.25 : 0), q[2]]);
  const n = path.length;
  const turn: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = path[(i - 1 + n) % n]!, c = path[i]!, d = path[(i + 1) % n]!;
    const t0x = c[0] - a[0], t0z = c[2] - a[2], t1x = d[0] - c[0], t1z = d[2] - c[2];
    const l0 = hypot(t0x, t0z) || 1, l1 = hypot(t1x, t1z) || 1;
    // signed curvature proxy: cross of unit tangents per metre (positive = left turn)
    turn.push(((t0z / l0) * (t1x / l1) - (t0x / l0) * (t1z / l1)) / ((l0 + l1) / 2));
  }
  // bank slope: raise the outside of the bend; smooth it
  let bank = turn.map((k) => clamp(k * 18 * p.banking, -0.35 * p.banking, 0.35 * p.banking));
  for (let pass = 0; pass < 3; pass++) bank = bank.map((v, i) => (bank[(i - 1 + n) % n]! + v * 2 + bank[(i + 1) % n]!) / 4);
  const dist: number[] = [0];
  for (let i = 1; i < n; i++) dist.push(dist[i - 1]! + hypot(path[i]![0] - path[i - 1]![0], path[i]![2] - path[i - 1]![2]));
  const length = dist[n - 1]! + hypot(path[0]![0] - path[n - 1]![0], path[0]![2] - path[n - 1]![2]);
  return { path, bank, turn, length, dist };
}

/** Frame at a path index: position, forward unit (XZ) and yaw. */
function frameAt(g: TrackGeo, i: number): { p: V3; fwd: [number, number]; yaw: number; left: [number, number] } {
  const n = g.path.length;
  const a = g.path[(i - 1 + n) % n]!, c = g.path[(i + 1) % n]!;
  const fx = c[0] - a[0], fz = c[2] - a[2];
  const l = hypot(fx, fz) || 1;
  const left = sideAt(g.path, i, true);
  return { p: g.path[i]!, fwd: [fx / l, fz / l], yaw: yawOf(fx, fz), left };
}

export function buildRaceTrack(p: TrackP, seed: number, ctx: Parameters<typeof groundSampler>[0]): AssetSpec {
  const pal = palette(p.theme);
  const scifi = p.theme === "scifi" || p.floating;
  const M = new Mats({
    road: matte("floorColour", scifi ? "#5E5878" : "#6E6470"),
    line: matte("trimColour", "#FFF0DC"),
    kerbA: matte("accentColour", "#F04C12"),
    kerbB: matte("trimColour", "#FFF0DC"),
    under: matte("detailColour", p.floating ? pal.cliff : pal.stoneShade),
    barrier: matte("wallColour", scifi ? "#8C86A8" : "#F2EAD8"),
    barrierStripe: matte("accentColour", scifi ? "#2FB4F8" : "#F04C12"),
    glow: glowing("glowColour", scifi ? "#7FE8FF" : pal.glow, 1.6),
    post: shiny("metalColour", pal.metal),
    banner: matte("accentColour", pal.banner),
    check: matte("detailColour", "#1E1430"),
    grass: matte("detailColour", pal.grass),
  });
  const ground = groundSampler(ctx);
  const g = trackGeometry(p, seed, ground);
  const n = g.path.length;
  const W = p.width;
  const parts: PartSpec[] = [];
  const thickness = p.floating ? 1.4 : 0;

  // --- surface (with banked ribbon, centre dashes, start line) ---
  const surfaceTris: { positions: number[]; indices: number[] } = { positions: [], indices: [] };
  const [L, R] = ribbonEdges(g.path, W, { closed: true, bank: g.bank, lift: 0 });
  for (let i = 0; i < n; i++) {
    const i2 = (i + 1) % n;
    const base = surfaceTris.positions.length / 3;
    surfaceTris.positions.push(...R[i]!, ...R[i2]!, ...L[i2]!, ...L[i]!);
    surfaceTris.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  parts.push({
    key: "surface",
    name: p.floating ? "Sky track" : "Track",
    type: "terrainFeature",
    mesh: (b) => {
      M.use(b, "road");
      ribbonMesh(b, g.path, W, { closed: true, bank: g.bank, lift: 0, skirt: p.floating ? 0 : 1.2, thickness });
      // dashed centre line
      M.use(b, "line");
      for (let i = 2; i < n; i += 4) ribbonMesh(b, [g.path[i]!, g.path[(i + 1) % n]!].map((q) => [q[0], q[1] + 0.03, q[2]] as V3), 0.3, { bank: [g.bank[i]!, g.bank[(i + 1) % n]!], lift: 0 });
      // chequered start line across index 0
      const f = frameAt(g, 0);
      const cells = 8;
      for (let r = 0; r < 2; r++) {
        for (let c = 0; c < cells; c++) {
          M.use(b, (r + c) % 2 ? "check" : "line");
          const s0 = -W / 2 + (W * c) / cells, s1 = s0 + W / cells;
          const z0 = r * 0.8 - 0.8, z1 = z0 + 0.8;
          const P = (s: number, z: number): V3 => [f.p[0] + f.left[0] * s + f.fwd[0] * z, f.p[1] + g.bank[0]! * s + 0.04, f.p[2] + f.left[1] * s + f.fwd[1] * z];
          const a = P(s0, z0), bb = P(s1, z0), cc = P(s1, z1), d = P(s0, z1);
          // ensure upward
          const ny = (bb[2] - a[2]) * (cc[0] - a[0]) - (bb[0] - a[0]) * (cc[2] - a[2]);
          if (ny >= 0) b.quad(a, bb, cc, d);
          else b.quad(d, cc, bb, a);
        }
      }
      if (p.floating) {
        // glowing edge strips under the lip
        M.use(b, "glow");
        ribbonMesh(b, g.path.map((q) => [q[0], q[1] - 0.3, q[2]] as V3), W + 0.3, { closed: true, bank: g.bank, lift: 0, thickness: 0.25, span: [W / 2, W / 2 + 0.15] });
        ribbonMesh(b, g.path.map((q) => [q[0], q[1] - 0.3, q[2]] as V3), W + 0.3, { closed: true, bank: g.bank, lift: 0, thickness: 0.25, span: [-W / 2 - 0.15, -W / 2] });
      }
    },
    gradient: false,
    collision: { shape: { kind: "meshProxy", mesh: "key:surface" }, mode: "solid", friction: 1.0 },
    tags: ["track", "road", "drivable"],
  });

  // --- kerbs on bends ---
  parts.push({
    key: "kerbs",
    parent: "surface",
    name: "Kerbs",
    type: "prop",
    mesh: (b) => {
      for (let i = 0; i < n; i++) {
        const k = g.turn[i]!;
        if (Math.abs(k) < 0.012) continue;
        const i2 = (i + 1) % n;
        // kerb on the inside of the bend
        const inside = k > 0 ? 1 : -1;
        M.use(b, i % 2 ? "kerbA" : "kerbB");
        const span: [number, number] = inside > 0 ? [W / 2 - 0.2, W / 2 + 1.0] : [-W / 2 - 1.0, -W / 2 + 0.2];
        ribbonMesh(b, [g.path[i]!, g.path[i2]!].map((q) => [q[0], q[1] + 0.06, q[2]] as V3), W, { bank: [g.bank[i]!, g.bank[i2]!], lift: 0, skirt: 0.2, span });
      }
    },
    gradient: false,
    collision: "none",
    tags: ["kerb"],
  });

  // --- barriers (outer walls with mesh-proxy colliders) ---
  const collisionMeshes: Record<string, { positions: number[]; indices: number[] }> = { surface: surfaceTris };
  if (p.barriers) {
    for (const side of ["left", "right"] as const) {
      const sg = side === "left" ? 1 : -1;
      const off = W / 2 + 1.4;
      const span: [number, number] = sg > 0 ? [off, off + 0.5] : [-off - 0.5, -off];
      const h = p.floating ? 0.9 : 1.1;
      const [eL, eR] = ribbonEdges(g.path, W, { closed: true, bank: g.bank, lift: 0, span });
      const cm = { positions: [] as number[], indices: [] as number[] };
      const inner = sg > 0 ? eR : eL;
      for (let i = 0; i < n; i++) {
        const i2 = (i + 1) % n;
        const a = inner[i]!, c = inner[i2]!;
        const base = cm.positions.length / 3;
        cm.positions.push(a[0], a[1] - 0.5, a[2], c[0], c[1] - 0.5, c[2], c[0], c[1] + h + 0.6, c[2], a[0], a[1] + h + 0.6, a[2]);
        cm.indices.push(base, base + 1, base + 2, base, base + 2, base + 3, base, base + 2, base + 1, base, base + 3, base + 2);
      }
      collisionMeshes[`barrier-${side}`] = cm;
      parts.push({
        key: `barrier-${side}`,
        parent: "surface",
        name: `Barrier (${side})`,
        type: "structure",
        mesh: (b) => {
          for (let i = 0; i < n; i++) {
            const i2 = (i + 1) % n;
            M.use(b, Math.floor(i / 2) % 2 ? "barrier" : "barrierStripe");
            const seg = [g.path[i]!, g.path[i2]!].map((q) => [q[0], q[1] + h * 0.5 + 0.0, q[2]] as V3);
            ribbonMesh(b, seg, W, { bank: [g.bank[i]!, g.bank[i2]!], lift: 0, thickness: h + (p.floating ? 0 : 0.4), span });
          }
          if (p.floating) {
            M.use(b, "glow");
            for (let i = 0; i < n; i += 6) {
              const q = eL[i]!, r = eR[i]!;
              b.with(() => (b.translate((q[0] + r[0]) / 2, (q[1] + r[1]) / 2 + h * 0.5 + 0.12, (q[2] + r[2]) / 2), sphere(b, 0.22, 5, 3)));
            }
          }
        },
        gradient: false,
        collision: { shape: { kind: "meshProxy", mesh: `key:barrier-${side}` }, mode: "solid", friction: 0.3 },
        tags: ["barrier", "wall"],
      });
    }
  }

  // --- checkpoints: ordered trigger gates, #0 is start/finish ---
  const N = p.checkpoints;
  const cpIdx: number[] = [];
  for (let c = 0; c < N; c++) {
    const target = (g.length * c) / N;
    let best = 0;
    for (let i = 0; i < n; i++) if (Math.abs(g.dist[i]! - target) < Math.abs(g.dist[best]! - target)) best = i;
    cpIdx.push(best);
  }
  const gateW = W + 2.4;
  cpIdx.forEach((i, c) => {
    const f = frameAt(g, i);
    const finish = c === 0;
    parts.push({
      key: `checkpoint-${c}`,
      parent: "surface",
      name: finish ? "Start / finish" : `Checkpoint ${c}`,
      type: "checkpoint",
      position: [f.p[0], f.p[1], f.p[2]],
      rotation: qClean(qYaw(f.yaw)),
      mesh: (b) => {
        // arch gate across the track (local +Z = travel direction, X across)
        M.use(b, "post");
        for (const sx of [-1, 1]) b.with(() => (b.translate((sx * gateW) / 2, 0, 0), cylinder(b, 0.25, 0.2, 5.6, b.seg(6, 4), { y0: -1.2 })));
        M.use(b, finish ? "check" : "banner");
        boxC(b, 0, 5.0, 0, gateW + 0.4, 0.9, 0.25);
        if (finish) {
          M.use(b, "line");
          for (let k = 1; k < 10; k += 2) boxC(b, -gateW / 2 + (gateW * (k + 0.5)) / 10, 5.22, 0, gateW / 10, 0.45, 0.27);
          for (let k = 0; k < 10; k += 2) boxC(b, -gateW / 2 + (gateW * (k + 0.5)) / 10, 4.78, 0, gateW / 10, 0.45, 0.27);
        }
        M.use(b, "glow");
        boxC(b, 0, 4.45, 0, gateW * 0.7, 0.12, 0.2);
      },
      collision: boxCollision([W / 2 + 0.5, 3, 0.75], [0, 2.5, 0], "trigger"),
      tags: finish ? ["checkpoint", "finish", "start"] : ["checkpoint"],
      behaviours: [behaviour("checkpoint", { index: c, total: N, lap: finish })],
      extras: { pathIndex: i, distance: Math.round(g.dist[i]! * 100) / 100 },
    });
  });
  // --- start grid: anchors behind the start line in two staggered columns ---
  const anchors: Record<string, { position: V3; rotation: [number, number, number, number] }> = {};
  const f0 = frameAt(g, cpIdx[0]!);
  for (let s = 0; s < p.startSlots; s++) {
    const row = Math.floor(s / 2), col = s % 2 ? -1 : 1;
    const back = 4 + row * 5 + (s % 2) * 2.2;
    // walk back along the path by `back` metres
    let i = cpIdx[0]!, d = 0;
    while (d < back) {
      const j = (i - 1 + n) % n;
      d += hypot(g.path[i]![0] - g.path[j]![0], g.path[i]![2] - g.path[j]![2]);
      i = j;
    }
    const f = frameAt(g, i);
    const lat = col * W * 0.22;
    anchors[`start${s + 1}`] = {
      position: [round2(f.p[0] + f.left[0] * lat), round2(f.p[1] + g.bank[i]! * lat + 0.05), round2(f.p[2] + f.left[1] * lat)],
      rotation: qClean(qYaw(f.yaw)) as [number, number, number, number],
    };
  }
  void f0;
  parts.push({
    key: "start-grid",
    parent: "surface",
    name: "Start grid",
    type: "spawn",
    mesh: (b) => {
      M.use(b, "line");
      for (const a of Object.values(anchors)) {
        b.with(() => {
          b.translate(a.position[0], a.position[1] - 0.02, a.position[2]);
          b.rotateQ(a.rotation);
          for (const [x, z, w, d] of [[0, 1.2, 2.2, 0.15], [-1.05, 0.6, 0.15, 1.3], [1.05, 0.6, 0.15, 1.3]] as [number, number, number, number][]) boxC(b, x, 0.02, z, w, 0.04, d);
        });
      }
    },
    gradient: false,
    collision: "none",
    tags: ["start", "grid", "spawn"],
    behaviours: [behaviour("startGrid", { slots: p.startSlots })],
    anchors,
  });

  // floating: a few cloud-rock pylons under the slab
  if (p.floating) {
    parts.push({
      key: "islets",
      parent: "surface",
      name: "Support islets",
      type: "terrainFeature",
      mesh: (b) => {
        M.use(b, "under");
        for (let i = 0; i < n; i += Math.max(4, Math.floor(n / 6))) {
          const q = g.path[i]!;
          b.with(() => {
            b.translate(q[0], q[1] - thickness + 0.05, q[2]);
            b.scale(1, -1, 1);
            cylinder(b, 2.8, 0.3, 4.5, 6, { phase: i });
          });
        }
      },
      collision: "none",
      tags: ["floating", "island"],
    });
  }

  return {
    root: { name: p.floating ? "Sky race track" : "Race track", type: "group", tags: ["race", "track", "racing", p.floating ? "floating" : "ground"], collision: "none", anchors: { ...anchors, finish: { position: [f0.p[0], f0.p[1], f0.p[2]], rotation: qClean(qYaw(f0.yaw)) as [number, number, number, number] } } },
    parts,
    collisionMeshes,
    extras: { length: Math.round(g.length * 10) / 10, checkpoints: N, startSlots: p.startSlots, pathPoints: n },
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export const raceTrackRecipe = defineRecipe({
  kind: "race-track",
  version: 1,
  title: "Race track",
  description: "Closed banked race loop with kerbs, chequered start line, start-grid anchors (start1..N), ordered checkpoint triggers and barrier walls; `floating` makes a glowing sky track.",
  tags: ["race", "track", "racing", "circuit", "kart", "loop", "speedway", "rally"],
  budgetClass: "landmark",
  params: RaceTrackParams,
  build: (p, seed, ctx) => buildRaceTrack(p, seed, ctx),
  examples: { circuit: {}, hilly: { hills: 8, size: 70, checkpoints: 8 }, sky: { floating: true, theme: "scifi", size: 50 }, small: { size: 30, width: 8, startSlots: 4, checkpoints: 4, barriers: false } },
});
