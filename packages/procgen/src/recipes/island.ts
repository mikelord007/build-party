/**
 * Floating island: a sky island authored floating `altitude` m above its root (the ground), with an
 * irregular grassy top, a grass lip over a dirt band, a tapering stratified rock underside with
 * stalactites, hanging rocks, roots and vines, themed trees, a stream pouring off the edge into a
 * misty waterfall, small satellite islets, optional tether chains, a soft shadow on the ground and a
 * spiral of floating stepping stones from the ground up to the top.
 *
 * Collision: only what you can stand on. The top is a mesh proxy (`key:top`, a slab following the
 * relief plus the tree trunks), the stepping stones are mesh proxies per flight of stones, the
 * islets are short cylinders at their top surface. The rock body, water, shadow and chains have none,
 * so the air under the island is free.
 */
import { z } from "zod";
import { createRng, derive } from "@buildparty/simulation";
import { MeshBuilder } from "../mesh/builder.js";
import { blob, cylinder, triOut, tube } from "../mesh/primitives.js";
import type { V3 } from "../mesh/types.js";
import { atan2, cos, hypot, sin, PI, TAU } from "../util/dmath.js";
import { cylinderCollision } from "./common.js";
import { DECOR_INFO, decorMesh, type DecorSpecies } from "./decor.js";
import { defineRecipe } from "./define.js";
import { chain } from "./kit.js";
import { type Theme, Theme as ThemeSchema, matte, palette, shiny, translucent } from "./palette.js";
import type { AssetSpec, PartSpec } from "./types.js";
import { drawFall, fallReach, waterMats, weld } from "./water.js";

export const FloatingIslandParams = z.strictObject({
  /** Mean radius of the top surface (m). */
  radius: z.number().min(3).max(60).default(9),
  /** Depth of the rocky underside relative to the radius (clamped so the tip stays well above the ground). */
  depth: z.number().min(0.3).max(3).default(1.1),
  /** Height of the top surface (its rim) above the root, which sits on the ground (m). */
  altitude: z.number().min(6).max(60).default(18),
  /** Small satellite islets floating around the island. */
  islets: z.number().int().min(0).max(4).default(2),
  /** Iron chains tethering the island to the ground. */
  chains: z.boolean().default(false),
  /** Spiral of floating stepping stones from the ground up to the top. */
  stairs: z.boolean().default(true),
  trees: z.number().int().min(0).max(24).default(4),
  /** A stream running off the edge into a waterfall that breaks up into mist mid-air. */
  waterfall: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});
export type FloatingIslandParams = z.infer<typeof FloatingIslandParams>;

const OUTLINE_POINTS = 24;
/** Stepping stones: rise per stone (jump apex is 1.25 m), centre spacing along the spiral, top radius. */
const STEP_RISE = 0.68;
const STEP_SPACING = 2.1;
const STEP_RADIUS = 0.9;
const STONES_PER_FLIGHT = 4;

interface ThemeSet {
  trees: DecorSpecies[];
  bushes: DecorSpecies[];
  ground: DecorSpecies[];
  rock: DecorSpecies;
}
const THEME_SETS: Record<Theme, ThemeSet> = {
  medieval: { trees: ["oak", "pine", "round-tree", "birch"], bushes: ["bush", "berry-bush"], ground: ["grass-tuft", "flowers", "mushrooms"], rock: "mossy-boulder" },
  scifi: { trees: ["crystal-tree", "giant-mushroom"], bushes: ["bush"], ground: ["glow-shrooms", "grass-tuft"], rock: "crystal" },
  underwater: { trees: ["kelp", "giant-mushroom"], bushes: ["coral"], ground: ["shells", "pebbles"], rock: "rock" },
  tropical: { trees: ["palm", "jungle-tree", "banana-plant"], bushes: ["hibiscus", "fern"], ground: ["flowers", "grass-tuft"], rock: "rock" },
  winter: { trees: ["snowy-pine", "snowy-pine", "dead-tree"], bushes: ["snowy-bush"], ground: ["snow-tuft"], rock: "frozen-rock" },
};

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const L = (b: MeshBuilder, l0: number, l1: number, l2: number): number => (b.lod === 0 ? l0 : b.lod === 1 ? l1 : l2);
const angDist = (a: number, c: number): number => {
  let d = (a - c) % TAU;
  if (d < 0) d += TAU;
  return d > PI ? TAU - d : d;
};

function islandMats(theme: Theme) {
  const pal = palette(theme);
  const winter = theme === "winter";
  return waterMats(theme).with({
    grass: matte("foliageColour", winter ? pal.snow : pal.grass),
    dirt: matte("floorColour", winter ? "#8E7C8A" : pal.dirt),
    cliff: matte("wallColour", pal.cliff),
    chain: shiny("metalColour", "#5A5468"),
    shadow: translucent(null, "#1E1430", 0.3),
    shadowSoft: translucent(null, "#1E1430", 0.13),
  });
}

/** One quad strip between two rings (same length), each face oriented away from `centre`. */
function band(b: MeshBuilder, A: readonly V3[], B: readonly V3[], centre: V3): void {
  const n = A.length;
  for (let i = 0; i < n; i++) {
    const a0 = A[i]!, a1 = A[(i + 1) % n]!, b0 = B[i]!, b1 = B[(i + 1) % n]!;
    triOut(b, a0, a1, b1, centre);
    triOut(b, a0, b1, b0, centre);
  }
}
/** Fan from a ring to a point, oriented away from `centre`. */
function fan(b: MeshBuilder, A: readonly V3[], tip: V3, centre: V3): void {
  for (let i = 0; i < A.length; i++) triOut(b, A[i]!, A[(i + 1) % A.length]!, tip, centre);
}
/** Upward-facing fan (flat-ish caps). */
function fanUp(b: MeshBuilder, A: readonly V3[], tip: V3): void {
  fan(b, A, tip, [tip[0], tip[1] - 100, tip[2]]);
}
function bandUp(b: MeshBuilder, A: readonly V3[], B: readonly V3[]): void {
  band(b, A, B, [0, A[0]![1] - 100, 0]);
}

interface Stone {
  x: number;
  y: number;
  z: number;
  r: number;
  noise: number[];
  tip: number;
  yaw: number;
}
interface Decor {
  species: DecorSpecies;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
  tree: boolean;
}
interface Islet {
  x: number;
  y: number;
  z: number;
  r: number;
  noise: number[];
  depth: number;
  decor: DecorSpecies;
}

export const floatingIslandRecipe = defineRecipe({
  kind: "floating-island",
  version: 1,
  title: "Floating island",
  description:
    "Sky island floating `altitude` m above its root on the ground: irregular grassy top with gentle relief, grass lip over a dirt band, tapering stratified rock underside with stalactites, roots and vines, themed trees, a stream that pours off the edge into a misty waterfall, satellite islets, optional tether chains, a soft ground shadow and a spiral of floating stepping stones up from the ground (anchor `ground`) to the top (anchor `top`). Only the top, the stones and the islets collide.",
  tags: ["island", "floating", "sky", "fantasy", "platform", "cloud", "landmark", "waterfall"],
  budgetClass: "landmark",
  params: FloatingIslandParams,
  build: (p, seed): AssetSpec => {
    const M = islandMats(p.theme);
    const set = THEME_SETS[p.theme];
    const rng = createRng(derive(seed, "island"));
    const R = p.radius, A = p.altitude;
    const N = OUTLINE_POINTS;

    // ---- outline: low harmonics + a little per-point noise --------------------------------------
    const ph = [rng.float() * TAU, rng.float() * TAU, rng.float() * TAU];
    const radOf: number[] = [];
    for (let i = 0; i < N; i++) {
      const a = (TAU * i) / N;
      const f = 1 + 0.1 * sin(2 * a + ph[0]!) + 0.07 * sin(3 * a + ph[1]!) + 0.04 * sin(5 * a + ph[2]!) + (rng.float() - 0.5) * 0.05;
      radOf.push(R * f);
    }
    const radAt = (a: number): number => {
      let t = ((a % TAU) + TAU) % TAU;
      t = (t / TAU) * N;
      const i = Math.floor(t) % N, k = t - Math.floor(t);
      return radOf[i]! * (1 - k) + radOf[(i + 1) % N]! * k;
    };
    const angles = Array.from({ length: N }, (_, i) => (TAU * i) / N);
    const relief = Math.min(0.25 + 0.03 * R, 1.4);
    const surfY = (s: number): number => A + relief * (1 - s * s);
    const lipOut = Math.min(0.035 * R, 0.3);
    const walkRadius = Math.min(...radOf);

    // ring builder: s = fraction of the outline radius (plus an absolute offset), y per point
    const ring = (s: number, add: number, y: (i: number) => number, jit?: number[]): V3[] =>
      angles.map((a, i) => {
        const r = radOf[i]! * s + add + (jit ? jit[i]! : 0);
        return [r * cos(a), y(i), r * sin(a)];
      });
    const noise = (amp: number): number[] => Array.from({ length: N }, () => (rng.float() - 0.5) * 2 * amp);

    // top relief rings
    const sTop = [1, 0.72, 0.42];
    const topRings = sTop.map((s, k) => {
      const n = k === 0 ? Array<number>(N).fill(0) : noise(0.08 * relief + 0.04);
      return ring(s, 0, (i) => surfY(s) + n[i]!);
    });
    const topCentre: V3 = [0, surfY(0) + 0.05, 0];

    // sides: lip, grass drip, dirt band
    const dripN = Array.from({ length: N }, (_, i) => (i % 2 ? 0.1 : 0.28) + rng.float() * 0.15);
    const lipRing = ring(1, lipOut, () => A - 0.22);
    const dripRing = ring(1, lipOut - 0.03, (i) => A - 0.42 - dripN[i]!);
    const dirtTop = ring(0.985, 0, () => A - 0.55);
    const dirtBot = ring(0.955, 0, () => A - 1.35 - rng.float() * 0.2, noise(0.12));

    // underside: clamp the depth so the tip stays >= 2.5 m above the ground
    const y0 = A - 1.4;
    const D = Math.max(1.2, Math.min(R * p.depth, (y0 - 2.5) / 1.06));
    const ts = [0, 0.16, 0.34, 0.52, 0.7, 0.85];
    const sOf = (t: number): number => 0.95 * (1 - 0.42 * t - 0.5 * t * t);
    const strata: { top: V3[]; bot: V3[] }[] = [];
    for (let k = 0; k < ts.length; k++) {
      const t0 = ts[k]!, t1 = k + 1 < ts.length ? ts[k + 1]! : 0.97;
      const jr = noise(0.06 * R * sOf(t0) + 0.05);
      const top = ring(sOf(t0), 0, (i) => y0 - D * t0 + (k === 0 ? 0 : (rng.float() - 0.5) * 0.25), jr);
      const jb = jr.map((v) => v * 0.8);
      const bot = ring(sOf(t1) * 1.08 + 0.02, 0, () => y0 - D * t1 + 0.18 * (1 + D / 12), jb);
      strata.push({ top, bot });
    }
    const tip: V3 = [(rng.float() - 0.5) * R * 0.1, y0 - D * 1.06, (rng.float() - 0.5) * R * 0.1];
    const pointOn = (rg: V3[], i: number): V3 => rg[((i % N) + N) % N]!;

    // ---- stepping stones: spiral down from the landing at aEnd -------------------------------------
    const aEnd = rng.float() * TAU;
    const stones: Stone[] = [];
    if (p.stairs) {
      const count = Math.max(2, Math.ceil(A / STEP_RISE) - 1);
      const rise = A / (count + 1);
      let a = aEnd;
      for (let j = 0; j < count; j++) {
        const Rs = radAt(a) + lipOut + 1.0;
        const y = A - (j + 1) * rise;
        stones.push({ x: Rs * cos(a), y, z: Rs * sin(a), r: STEP_RADIUS * (0.95 + rng.float() * 0.1), noise: Array.from({ length: 7 }, () => rng.float()), tip: 0.6 + rng.float() * 0.6, yaw: rng.float() * TAU });
        a -= STEP_SPACING / Rs;
      }
      stones.reverse(); // ground first
    }
    const groundAnchor: V3 = stones.length ? [Math.round(stones[0]!.x * 1.15 * 100) / 100, 0, Math.round(stones[0]!.z * 1.15 * 100) / 100] : [Math.round((radAt(aEnd) + 2) * cos(aEnd) * 100) / 100, 0, Math.round((radAt(aEnd) + 2) * sin(aEnd) * 100) / 100];

    // ---- waterfall: in the widest gap between the stones it would pour onto --------------------------
    const Wf = clamp(R * 0.26, 1.5, 4.5);
    let Hf = clamp(A * 0.55, 3, 20);
    let aW = aEnd + PI;
    if (p.waterfall) {
      const pick = (H: number): { a: number; gap: number } => {
        const near = stones.filter((s) => s.y > A - H - 2.5);
        let best = { a: aEnd + PI, gap: -1 };
        for (let k = 0; k < 72; k++) {
          const a = aEnd + (TAU * k) / 72;
          let g = angDist(a, aEnd) * radAt(a);
          for (const s of near) g = Math.min(g, angDist(a, atan2(s.z, s.x)) * radAt(a));
          if (g > best.gap) best = { a, gap: g };
        }
        return best;
      };
      let b = pick(Hf);
      while (b.gap < Wf / 2 + fallReach(Hf) * 0.5 + 1.6 && Hf > 3) {
        Hf = Math.max(3, Hf - 1.5);
        b = pick(Hf);
      }
      aW = b.a;
    }
    const iW = Math.round(((((aW % TAU) + TAU) % TAU) / TAU) * N) % N;
    aW = angles[iW]!;
    const rW = radOf[iW]!;
    const dirW: V3 = [cos(aW), 0, sin(aW)];
    const perpW: V3 = [-sin(aW), 0, cos(aW)];
    const pondS = 0.34;
    const pondR = clamp(Wf * 0.55 + 0.5, 1.1, 2.6);

    // ---- top decor ------------------------------------------------------------------------------
    const landing: V3 = [radAt(aEnd) * 0.88 * cos(aEnd), 0, radAt(aEnd) * 0.88 * sin(aEnd)];
    const decor: Decor[] = [];
    const clearOf = (x: number, z: number, r: number): boolean => {
      const a = atan2(z, x), d = Math.sqrt(x * x + z * z);
      if (d + r > radAt(a) * 0.86) return false;
      if (hypot(x - landing[0], z - landing[2]) < r + 2.2) return false;
      if (p.waterfall) {
        const along = x * dirW[0] + z * dirW[2], across = Math.abs(x * perpW[0] + z * perpW[2]);
        if (along > rW * pondS - pondR - r && across < Wf * 0.5 + 0.8 + r) return false;
        if (hypot(x - dirW[0] * rW * pondS, z - dirW[2] * rW * pondS) < pondR + r + 0.5) return false;
      }
      for (const o of decor) if (hypot(x - o.x, z - o.z) < r + DECOR_INFO[o.species].radius * o.scale * 0.8) return false;
      return true;
    };
    const place = (species: DecorSpecies, tree: boolean, sMin: number, sMax: number): void => {
      const scale = tree ? 0.85 + rng.float() * 0.3 : 0.8 + rng.float() * 0.5;
      const r = DECOR_INFO[species].radius * scale * (tree ? 0.75 : 0.6);
      for (let tries = 0; tries < 30; tries++) {
        const a = rng.float() * TAU, s = sMin + rng.float() * (sMax - sMin);
        const x = radAt(a) * s * cos(a), z = radAt(a) * s * sin(a);
        if (!clearOf(x, z, r)) continue;
        decor.push({ species, x, y: surfY(s) - 0.05, z, yaw: rng.float() * TAU, scale, tree });
        return;
      }
    };
    for (let i = 0; i < p.trees; i++) place(set.trees[i % set.trees.length]!, true, 0.12, 0.7);
    const nb = clamp(Math.round(R / 3.5), 1, 6), ng = clamp(Math.round(R / 2), 2, 10);
    for (let i = 0; i < nb; i++) place(set.bushes[i % set.bushes.length]!, false, 0.3, 0.8);
    for (let i = 0; i < ng; i++) place(set.ground[i % set.ground.length]!, false, 0.2, 0.85);
    place(set.rock, false, 0.4, 0.8);

    // ---- islets ------------------------------------------------------------------------------------
    const islets: Islet[] = [];
    for (let k = 0; k < p.islets; k++) {
      const r = clamp(R * (0.16 + rng.float() * 0.1), 1.1, 4.5);
      for (let tries = 0; tries < 24; tries++) {
        const a = rng.float() * TAU;
        if (p.waterfall && angDist(a, aW) < 0.5 + (Wf + 2) / Math.max(R, 1)) continue;
        const d = radAt(a) + lipOut + 3.6 + r * 1.2 + rng.float() * 2.5;
        const y = clamp(A + (rng.float() - 0.65) * 7, 3.2 + r * 1.1, A + 4);
        const x = d * cos(a), z = d * sin(a);
        if (islets.some((o) => hypot(o.x - x, o.z - z) < o.r + r + 2)) continue;
        if (stones.some((s) => hypot(s.x - x, s.z - z) < r + 2.2 && Math.abs(s.y - y) < r * 1.4 + 2)) continue;
        islets.push({ x, y, z, r, noise: Array.from({ length: 10 }, () => rng.float()), depth: r * (1 + rng.float() * 0.6), decor: (k % 2 ? set.ground[0] : set.bushes[0])! });
        break;
      }
    }

    // ---- chains: tether points with the best clearance from the stones and the waterfall ------------
    const chains: { a: V3; c: V3 }[] = [];
    if (p.chains) {
      const cands: { ang: number; a: V3; c: V3; score: number }[] = [];
      const tIdx = 1;
      for (let k = 0; k < 24; k++) {
        const i = k;
        const top = pointOn(strata[tIdx]!.top, i);
        const ang = angles[i]!;
        const gr = radOf[i]! * 1.2 + 2.5;
        const c: V3 = [gr * cos(ang), 0.35, gr * sin(ang)];
        const a: V3 = [top[0] * 0.95, top[1] - 0.2, top[2] * 0.95];
        let score = 99;
        for (let q = 0; q <= 12; q++) {
          const t = q / 12;
          const pt: V3 = [a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t, a[2] + (c[2] - a[2]) * t];
          for (const s of stones) score = Math.min(score, hypot(pt[0] - s.x, (pt[1] - s.y) * 0.7, pt[2] - s.z));
        }
        if (p.waterfall && angDist(ang, aW) < 0.9) score = -1;
        cands.push({ ang, a, c, score });
      }
      cands.sort((u, v) => v.score - u.score);
      for (const cd of cands) {
        if (chains.length >= 3) break;
        if (chains.some((o) => angDist(atan2(o.c[2], o.c[0]), cd.ang) < 1.4)) continue;
        chains.push({ a: cd.a, c: cd.c });
      }
    }

    // ---- parts -------------------------------------------------------------------------------------
    const parts: PartSpec[] = [];
    const collisionMeshes: Record<string, { positions: number[]; indices: number[] }> = {};
    const flowing = { materials: ["waterFlow", "foam"], speed: 1.2 };

    // walkable top: a slab following the relief, plus the tree trunks
    {
      const probe = new MeshBuilder(1);
      probe.mat("c", matte(null, "#FFFFFF"));
      const base = ring(1, 0.05, () => A - 1.2);
      const edge = ring(1, 0.05, () => A);
      band(probe, base, edge, [0, A - 0.6, 0]);
      bandUp(probe, topRings[0]!.map((v, i) => [v[0] + 0.05 * cos(angles[i]!), v[1], v[2] + 0.05 * sin(angles[i]!)] as V3), topRings[1]!);
      bandUp(probe, topRings[1]!, topRings[2]!);
      fanUp(probe, topRings[2]!, topCentre);
      fan(probe, base, [0, A - 1.2, 0], [0, A, 0]);
      let ymax = surfY(0) + 0.2;
      for (const d of decor) {
        const c = DECOR_INFO[d.species].collider;
        if (!d.tree || !c) continue;
        const h = c.height * d.scale;
        ymax = Math.max(ymax, d.y + h);
        probe.with(() => (probe.translate(d.x, d.y - 0.2, d.z), cylinder(probe, c.radius * d.scale, c.radius * d.scale, h + 0.2, 6)));
      }
      const m = probe.build({ gradient: false });
      collisionMeshes["top"] = weld(m.positions, m.indices);
      const xs = radOf.map((r, i) => (r + 0.1) * cos(angles[i]!)), zs = radOf.map((r, i) => (r + 0.1) * sin(angles[i]!));
      parts.push({
        key: "top",
        name: "Island top (collision)",
        type: "terrainFeature",
        collision: { shape: { kind: "meshProxy", mesh: "key:top" }, mode: "solid", friction: 0.8 },
        bounds: { min: [Math.min(...xs), A - 1.2, Math.min(...zs)], max: [Math.max(...xs), Math.round(ymax * 100) / 100, Math.max(...zs)] },
        tags: ["walkable", "island-top"],
      });
    }

    if (decor.length) {
      parts.push({
        key: "vegetation",
        name: "Trees and plants",
        type: "vegetation",
        gradient: false,
        mesh: (b) => {
          const lod0 = b.lod;
          // many trees: draw them one LOD coarser so the island stays inside its budget
          const bump = p.trees > 8 ? 1 : 0;
          for (const d of decor) {
            if (b.lod === 2 && !d.tree && DECOR_INFO[d.species].category === "ground") continue;
            b.lod = Math.min(2, lod0 + (d.tree ? bump : 0));
            b.with(() => (b.translate(d.x, d.y, d.z), b.rotateY(d.yaw), b.scale(d.scale), decorMesh(b, d.species, p.theme)));
          }
          b.lod = lod0;
        },
        collision: "none",
        tags: ["trees", "vegetation"],
      });
    }

    if (p.waterfall) {
      const lip: V3 = [dirW[0] * (rW + lipOut + 0.05), A - 0.12, dirW[2] * (rW + lipOut + 0.05)];
      parts.push({
        key: "waterfall",
        name: "Waterfall",
        type: "terrainFeature",
        gradient: false,
        mesh: (b) => {
          // spring pond
          const pc: V3 = [dirW[0] * rW * pondS, surfY(pondS) + 0.06, dirW[2] * rW * pondS];
          const pn = L(b, 10, 8, 6);
          const pond: V3[] = [];
          for (let i = 0; i < pn; i++) {
            const a = (TAU * i) / pn;
            pond.push([pc[0] + pondR * cos(a), pc[1], pc[2] + pondR * 0.85 * sin(a)]);
          }
          M.use(b, "pool");
          fanUp(b, pond, pc);
          // stream: from the pond to the lip, widening, with a slight meander
          const segs = L(b, 7, 5, 3);
          const sA = pondS + (pondR * 0.6) / rW;
          const left: V3[] = [], right: V3[] = [];
          for (let k = 0; k <= segs; k++) {
            const t = k / segs;
            const s = sA + (1 + (lipOut + 0.05) / rW - sA) * t;
            const w = Wf * (0.42 + 0.1 * t);
            const m = sin(t * PI * 1.5) * 0.35 * (1 - t);
            const cx = dirW[0] * rW * s + perpW[0] * m, cz = dirW[2] * rW * s + perpW[2] * m;
            const y = Math.max(surfY(Math.min(s, 1)), A) + 0.07 - (t === 1 ? 0.19 : 0);
            left.push([cx + perpW[0] * w, y, cz + perpW[2] * w]);
            right.push([cx - perpW[0] * w, y, cz - perpW[2] * w]);
          }
          M.use(b, "waterFlow");
          for (let k = 0; k < segs; k++) {
            b.grey(k % 2 ? 0.92 : 1);
            const c: V3 = [0, left[k]![1] - 50, 0];
            triOut(b, left[k]!, right[k]!, right[k + 1]!, c);
            triOut(b, left[k]!, right[k + 1]!, left[k + 1]!, c);
          }
          b.grey(1);
          // bank stones along the stream and round the pond
          M.use(b, "rock");
          const nst = L(b, 10, 6, 3);
          for (let k = 0; k < nst; k++) {
            const t = (k + 0.5) / nst;
            const side = k % 2 ? 1 : -1;
            const s = sA + (0.97 - sA) * t;
            const w = Wf * (0.42 + 0.1 * t) + 0.25;
            const x = dirW[0] * rW * s + perpW[0] * w * side, z = dirW[2] * rW * s + perpW[2] * w * side;
            b.with(() => (b.translate(x, surfY(s) + 0.02, z), blob(b, 0.3 + (k % 3) * 0.08, b.rng, { subdiv: 0, roughness: 0.35, stretch: [1.2, 0.6, 1], floor: 0.2 })));
          }
          const npr = L(b, 6, 4, 0);
          for (let k = 0; k < npr; k++) {
            const a = aW + PI * 0.35 + (k * PI * 1.3) / Math.max(1, npr - 1);
            b.with(() => (b.translate(pc[0] + (pondR + 0.15) * cos(a), pc[1] - 0.05, pc[2] + (pondR + 0.15) * 0.85 * sin(a)), blob(b, 0.35, b.rng, { subdiv: 0, roughness: 0.35, stretch: [1.2, 0.6, 1], floor: 0.2 })));
          }
          // the fall, pouring outwards (+Z of drawFall = outwards)
          b.with(() => {
            b.translate(lip[0], lip[1], lip[2]);
            b.rotateY(PI / 2 - aW);
            drawFall(b, M, { height: Hf, width: Wf, flow: "curtain", base: "mist" });
          });
        },
        collision: "none",
        tags: ["waterfall", "water", "flowing-water"],
        anchors: { lip: { position: [Math.round(lip[0] * 100) / 100, Math.round(lip[1] * 100) / 100, Math.round(lip[2] * 100) / 100] } },
        extras: { flowingWater: flowing },
      });
    }

    // stepping stones, a flight per part (visual + mesh-proxy collision of the walkable tops)
    for (let f = 0; f * STONES_PER_FLIGHT < stones.length; f++) {
      const flight = stones.slice(f * STONES_PER_FLIGHT, (f + 1) * STONES_PER_FLIGHT);
      const key = `steps-${f + 1}`;
      parts.push({
        key,
        name: `Stepping stones ${f + 1}`,
        type: "terrainFeature",
        gradient: false,
        mesh: (b) => {
          for (const s of flight) {
            const n = L(b, 7, 6, 5);
            const ringAt = (k: number, y: number, add: number): V3[] => {
              const out: V3[] = [];
              for (let i = 0; i < n; i++) {
                const a = s.yaw + (TAU * i) / n;
                const r = (s.r + add) * (0.9 + 0.18 * s.noise[i % 7]!);
                out.push([s.x + r * cos(a), s.y + y + (k ? (s.noise[(i + 3) % 7]! - 0.5) * 0.12 : 0), s.z + r * sin(a)]);
              }
              return out;
            };
            const top = ringAt(0, 0, 0);
            const lip = ringAt(1, -0.16, 0.08);
            const side = ringAt(2, -0.45, -0.02);
            const tipP: V3 = [s.x + (s.noise[1]! - 0.5) * 0.3, s.y - 0.45 - s.tip, s.z + (s.noise[2]! - 0.5) * 0.3];
            const cIn: V3 = [s.x, s.y - 0.3, s.z];
            M.use(b, "grass");
            fanUp(b, top, [s.x, s.y + 0.04, s.z]);
            band(b, top, lip, cIn);
            M.use(b, "cliff");
            band(b, lip, side, cIn);
            b.grey(0.85);
            fan(b, side, tipP, cIn);
            b.grey(1);
          }
        },
        collision: { shape: { kind: "meshProxy", mesh: `key:${key}` }, mode: "solid", friction: 0.8 },
        tags: ["stepping-stones", "walkable"],
      });
      const probe = new MeshBuilder(1);
      probe.mat("c", matte(null, "#FFFFFF"));
      for (const s of flight) probe.with(() => (probe.translate(s.x, s.y - 0.45, s.z), cylinder(probe, s.r * 0.98, s.r * 0.98, 0.45, 7)));
      const m = probe.build({ gradient: false });
      collisionMeshes[key] = weld(m.positions, m.indices);
    }

    islets.forEach((it, k) => {
      parts.push({
        key: `islet-${k + 1}`,
        name: `Islet ${k + 1}`,
        type: "terrainFeature",
        position: [Math.round(it.x * 100) / 100, Math.round(it.y * 100) / 100, Math.round(it.z * 100) / 100],
        gradient: false,
        mesh: (b) => {
          const n = L(b, 10, 8, 6);
          const ringAt = (s: number, y: number, j: number): V3[] => {
            const out: V3[] = [];
            for (let i = 0; i < n; i++) {
              const a = (TAU * i) / n;
              const r = it.r * s * (0.86 + 0.28 * it.noise[(i * 10) / n | 0]!) + j * (it.noise[(i + 4) % 10]! - 0.5) * 0.3;
              out.push([r * cos(a), y + (j ? (it.noise[(i + 7) % 10]! - 0.5) * 0.15 : 0), r * sin(a)]);
            }
            return out;
          };
          const top = ringAt(1, 0, 0);
          const lip = ringAt(1.05, -0.22, 0);
          const dirt = ringAt(0.96, -0.55, 1);
          const mid = ringAt(0.7, -0.55 - it.depth * 0.45, 1);
          const low = ringAt(0.32, -0.55 - it.depth * 0.8, 1);
          const tipP: V3 = [(it.noise[3]! - 0.5) * it.r * 0.3, -0.55 - it.depth * 1.15, (it.noise[5]! - 0.5) * it.r * 0.3];
          const cIn: V3 = [0, -0.3, 0];
          M.use(b, "grass");
          fanUp(b, top, [0, 0.12, 0]);
          band(b, top, lip, cIn);
          M.use(b, "dirt");
          band(b, lip, dirt, cIn);
          M.use(b, "cliff");
          band(b, dirt, mid, cIn);
          b.grey(0.88);
          band(b, mid, low, cIn);
          b.grey(0.78);
          fan(b, low, tipP, cIn);
          b.grey(1);
          if (b.lod < 2) b.with(() => (b.translate(it.r * 0.2, 0.02, -it.r * 0.15), decorMesh(b, it.decor, p.theme)));
        },
        collision: cylinderCollision(Math.round(it.r * 0.9 * 100) / 100, 0.6, [0, -0.3, 0]),
        tags: ["islet", "floating", "walkable"],
      });
    });

    if (chains.length) {
      parts.push({
        key: "chains",
        name: "Tether chains",
        type: "prop",
        gradient: false,
        mesh: (b) => {
          for (const c of chains) {
            M.use(b, "chain");
            chain(b, c.a, c.c, 6, 0.16);
            // ground anchor: a stone block with an iron ring post
            M.use(b, "cliff");
            b.with(() => (b.translate(c.c[0], -0.1, c.c[2]), blob(b, 0.9, b.rng, { subdiv: 0, roughness: 0.25, stretch: [1.2, 0.7, 1.2], floor: 0.1 })));
            M.use(b, "chain");
            b.with(() => (b.translate(c.c[0], 0.4, c.c[2]), cylinder(b, 0.22, 0.18, 0.3, L(b, 6, 6, 4))));
          }
        },
        collision: "none",
        tags: ["chain"],
      });
    }

    // stalactites, hanging rocks, roots and vines (LOD-independent placement)
    const stal: { i: number; k: number; len: number; r: number }[] = [];
    const nStal = Math.round(clamp(R * 1.1, 6, 22));
    const sizeK = clamp(R / 9, 0.6, 2.2);
    for (let q = 0; q < nStal; q++) {
      const k = 1 + Math.floor(rng.float() * 3);
      stal.push({ i: Math.floor(rng.float() * N), k, len: (0.7 + rng.float() * 1.6) * sizeK, r: (0.25 + rng.float() * 0.2) * sizeK });
    }
    const hanging: { i: number; k: number; r: number }[] = [];
    for (let q = 0; q < Math.round(clamp(R * 0.4, 2, 7)); q++) hanging.push({ i: Math.floor(rng.float() * N), k: 1 + Math.floor(rng.float() * 3), r: (0.4 + rng.float() * 0.5) * sizeK });
    const rootsL: { i: number; len: number; bend: number[] }[] = [];
    for (let q = 0; q < Math.round(clamp(R * 0.9, 5, 18)); q++) rootsL.push({ i: Math.floor(rng.float() * N), len: (0.8 + rng.float() * 1.8) * Math.min(1.6, sizeK), bend: [rng.float() - 0.5, rng.float() - 0.5, rng.float() - 0.5] });
    const vines: { i: number; len: number; bend: number[] }[] = [];
    for (let q = 0; q < Math.round(clamp(R * 0.7, 4, 14)); q++) {
      const i = Math.floor(rng.float() * N);
      if (p.waterfall && Math.min(Math.abs(i - iW), N - Math.abs(i - iW)) < 2) continue;
      vines.push({ i, len: (1.4 + rng.float() * 2.8) * Math.min(1.5, sizeK), bend: [rng.float() - 0.5, rng.float() - 0.5, rng.float() - 0.5] });
    }

    const topY = Math.round(A * 100) / 100;
    const outline = radOf.map((r, i) => [Math.round(r * cos(angles[i]!) * 100) / 100, Math.round(r * sin(angles[i]!) * 100) / 100]);
    const islandExtras = { topY, outline, walkRadius: Math.round(walkRadius * 0.95 * 100) / 100 };

    return {
      root: {
        name: "Floating island",
        type: "terrainFeature",
        gradient: false,
        mesh: (b) => {
          const step = b.lod === 2 ? 2 : 1;
          const sub = (rg: V3[]): V3[] => rg.filter((_, i) => i % step === 0);
          const cIn: V3 = [0, A - 1, 0];
          // soft ground shadow (two translucent layers)
          const sh = (s: number): V3[] => sub(ring(s * 0.92, 0, () => 0.05));
          M.use(b, "shadow");
          fanUp(b, sh(0.72), [0, 0.05, 0]);
          M.use(b, "shadowSoft");
          bandUp(b, sh(1.02), sh(0.72));
          // top with relief rings
          M.use(b, "grass");
          if (b.lod < 2) {
            bandUp(b, topRings[0]!, topRings[1]!);
            b.grey(0.95);
            bandUp(b, topRings[1]!, topRings[2]!);
            b.grey(1);
            fanUp(b, topRings[2]!, topCentre);
          } else {
            bandUp(b, sub(topRings[0]!), sub(topRings[2]!));
            fanUp(b, sub(topRings[2]!), topCentre);
          }
          // grass lip and drip edge
          band(b, sub(topRings[0]!), sub(lipRing), cIn);
          b.grey(0.85);
          band(b, sub(lipRing), sub(dripRing), cIn);
          b.grey(0.7);
          band(b, sub(dripRing), sub(dirtTop), [0, A + 3, 0]);
          b.grey(1);
          // dirt band
          M.use(b, "dirt");
          band(b, sub(dirtTop), sub(dirtBot), cIn);
          b.grey(0.8);
          band(b, sub(dirtBot), sub(strata[0]!.top), [0, A + 3, 0]);
          b.grey(1);
          // stratified rock underside (each stratum overhangs the next)
          M.use(b, "cliff");
          const sk = b.lod === 2 ? [0, 2, 4] : [0, 1, 2, 3, 4, 5];
          for (let q = 0; q < sk.length; q++) {
            const k = sk[q]!;
            const top = sub(strata[k]!.top);
            const bot = sub(b.lod === 2 && k < 5 ? strata[k + 1]!.bot : strata[k]!.bot);
            b.grey(k % 2 ? 0.86 : 1);
            band(b, top, bot, [0, top[0]![1] + 0.3, 0]);
            const next = q + 1 < sk.length ? sub(strata[sk[q + 1]!]!.top) : null;
            b.grey(0.68);
            if (next) band(b, bot, next, [0, bot[0]![1] + 3, 0]);
            else fan(b, bot, tip, [0, bot[0]![1] + 3, 0]);
          }
          b.grey(1);
          // stalactites hanging from the strata
          const sides = L(b, 5, 4, 3);
          stal.forEach((s, q) => {
            if (b.lod === 1 && q % 3 === 2) return;
            if (b.lod === 2 && q % 2) return;
            const at = pointOn(strata[s.k]!.bot, s.i);
            const len = Math.min(s.len, at[1] - 1.5);
            if (len < 0.3) return;
            b.grey(q % 2 ? 0.8 : 0.92);
            b.with(() => (b.translate(at[0] * 0.93, at[1] + 0.25, at[2] * 0.93), b.rotateX(PI), cylinder(b, s.r, 0, len + 0.25, sides)));
          });
          b.grey(1);
          hanging.forEach((h, q) => {
            if (b.lod === 2 && q % 2) return;
            const at = pointOn(strata[h.k]!.bot, h.i);
            b.grey(q % 2 ? 0.78 : 0.9);
            b.with(() => (b.translate(at[0] * 0.95, Math.max(at[1] - h.r * 0.6, 1.5 + h.r), at[2] * 0.95), blob(b, h.r, b.rng, { subdiv: 0, roughness: 0.35, stretch: [1, 1.35, 1] })));
          });
          b.grey(1);
          // roots out of the dirt band, vines over the grass lip
          if (b.lod < 2) {
            M.use(b, "dirt");
            b.grey(0.55);
            rootsL.forEach((rt, q) => {
              if (b.lod === 1 && q % 2) return;
              const a = pointOn(dirtBot, rt.i);
              const out: V3 = [cos(angles[rt.i]!), 0, sin(angles[rt.i]!)];
              const path: V3[] = [];
              for (let k = 0; k <= 3; k++) {
                const t = k / 3;
                path.push([a[0] - out[0] * 0.15 + out[0] * (rt.bend[0]! * 0.6 * t) + rt.bend[1]! * 0.4 * t * t, a[1] + 0.35 - rt.len * t, a[2] - out[2] * 0.15 + out[2] * (rt.bend[0]! * 0.6 * t) + rt.bend[2]! * 0.4 * t * t]);
              }
              tube(b, path, [0.13, 0.09, 0.06, 0.02], L(b, 4, 3, 3), false);
            });
            M.use(b, "grass");
            vines.forEach((v, q) => {
              if (b.lod === 1 && q % 2) return;
              const a = pointOn(dripRing, v.i);
              const out: V3 = [cos(angles[v.i]!), 0, sin(angles[v.i]!)];
              const path: V3[] = [];
              const nk = L(b, 4, 3, 2);
              for (let k = 0; k <= nk; k++) {
                const t = k / nk;
                path.push([a[0] + out[0] * (0.05 - 0.25 * t * t) + v.bend[1]! * 0.3 * t, a[1] + 0.1 - v.len * t, a[2] + out[2] * (0.05 - 0.25 * t * t) + v.bend[2]! * 0.3 * t]);
              }
              b.grey(0.72);
              tube(b, path, 0.05, 3, false);
              b.grey(0.9);
              for (let k = 1; k <= (b.lod ? 1 : 3); k++) {
                const t = k / 3.3;
                b.with(() => (b.translate(path[0]![0] + (path[nk]![0] - path[0]![0]) * t, a[1] + 0.1 - v.len * t, path[0]![2] + (path[nk]![2] - path[0]![2]) * t), b.rotateY(k * 1.9 + q), blob(b, 0.17, b.rng, { subdiv: 0, roughness: 0.2, stretch: [1.3, 0.7, 0.6] })));
              }
            });
            b.grey(1);
          }
        },
        collision: "none",
        tags: ["island", "floating", "sky"],
        anchors: { top: { position: [0, Math.round(topCentre[1] * 100) / 100, 0] }, ground: { position: groundAnchor } },
        extras: { island: islandExtras, ...(p.waterfall ? { flowingWater: flowing } : {}) },
      },
      parts,
      collisionMeshes,
      extras: { island: islandExtras, ...(p.waterfall ? { flowingWater: flowing } : {}) },
    };
  },
  examples: {
    island: {},
    small: { radius: 5, trees: 1, waterfall: false, altitude: 8, islets: 0 },
    frosty: { theme: "winter", radius: 8, chains: true },
    high: { altitude: 40, islets: 4, radius: 12, trees: 7 },
    tropical: { theme: "tropical", radius: 14, trees: 10, islets: 3 },
  },
});

