/**
 * `shapes`: an arbitrary object composed from a small, validated list of primitive parts (box,
 * rounded box, sphere/ellipsoid, cylinder, cone, capsule, torus, wedge). This is how agents build
 * things that have no recipe or library prefab ("a banana", "a snowmobile") without a text-to-3D
 * provider: the model describes the parts, this recipe turns them into ONE entity with a merged,
 * flat-shaded, vertex-coloured mesh, LODs (segment counts follow the LOD detail) and a box-compound
 * collision proxy (one oriented box per solid part).
 *
 * Object space: metres, y up, +z = front, x = right. Part `at` is the part's centre, `size` its full
 * extents in its own frame, `rot` degrees about x, y, z (applied z, then x, then y). The object is
 * grounded (lowest point on y = 0) unless `ground` is false. Deterministic from the params.
 */
import { z } from "zod";
import { MeshBuilder } from "../mesh/builder.js";
import { apply, mul, rotationX, rotationY, rotationZ, scaling, translation, type Mat } from "../mesh/matrix.js";
import { bevelBox, boxC, cylinder, extrude, lathe, sphere, torus } from "../mesh/primitives.js";
import type { MaterialDef, V2, V3 } from "../mesh/types.js";
import { ProcgenError } from "../errors.js";
import { cos as dcos, hypot as dhypot, sin as dsin } from "../util/dmath.js";
import { defineRecipe, HexColour } from "./define.js";
import type { AssetSpec } from "./types.js";

export const SHAPE_KINDS = ["box", "roundedBox", "sphere", "cylinder", "cone", "capsule", "torus", "wedge"] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];
export const SHAPE_MATERIALS = ["matte", "glossy", "metal", "glass", "glow"] as const;
export type ShapeMaterial = (typeof SHAPE_MATERIALS)[number];

/** Limits (also quoted in the agent tool reference). */
export const SHAPES_LIMITS = { maxParts: 40, maxPartSize: 20, maxExtent: 40, minPartSize: 0.02 } as const;

const Dim = z.number().min(SHAPES_LIMITS.minPartSize).max(SHAPES_LIMITS.maxPartSize);
const Deg = z.number().min(-360).max(360);

export const ShapePart = z.strictObject({
  shape: z.enum(SHAPE_KINDS),
  /** Full extents [x, y, z] (m) in the part's own frame. */
  size: z.tuple([Dim, Dim, Dim]),
  /** Part centre in object space (m). */
  at: z.tuple([z.number().min(-20).max(20), z.number().min(-10).max(40), z.number().min(-20).max(20)]).default([0, 0, 0]),
  /** Degrees about x, y, z (applied z, then x, then y). */
  rot: z.tuple([Deg, Deg, Deg]).default([0, 0, 0]),
  color: HexColour,
  mat: z.enum(SHAPE_MATERIALS).default("matte"),
  /** Decorative parts (thin trims, antennae) can opt out of collision. */
  solid: z.boolean().default(true),
});
export type ShapePart = z.output<typeof ShapePart>;

export const ShapesParams = z
  .strictObject({
    name: z.string().trim().min(1).max(80).default("Object"),
    parts: z.array(ShapePart).min(1).max(SHAPES_LIMITS.maxParts),
    /** Uniform scale of the whole object. */
    scale: z.number().min(0.1).max(10).default(1),
    /** Put the lowest point on y = 0. */
    ground: z.boolean().default(true),
  })
  .superRefine((p, ctx) => {
    const b = shapesBounds(p.parts);
    const ext = [0, 1, 2].map((k) => (b.max[k]! - b.min[k]!) * p.scale);
    if (ext.some((e) => e > SHAPES_LIMITS.maxExtent)) {
      ctx.addIssue({ code: "custom", path: ["parts"], message: `the object is ${ext.map((e) => e.toFixed(1)).join(" x ")} m; every extent must be <= ${SHAPES_LIMITS.maxExtent} m (shrink sizes / scale)` });
    }
  });
export type ShapesParams = z.output<typeof ShapesParams>;

const RAD = Math.PI / 180;

/** Part frame in object space (unscaled, ungrounded): T(at) * Ry * Rx * Rz. */
export function partMatrix(p: Pick<ShapePart, "at" | "rot">): Mat {
  return mul(translation(p.at[0], p.at[1], p.at[2]), mul(rotationY(p.rot[1] * RAD), mul(rotationX(p.rot[0] * RAD), rotationZ(p.rot[2] * RAD))));
}

/** The 8 corners of a part's size box in object space. */
export function partCorners(p: Pick<ShapePart, "at" | "rot" | "size">): V3[] {
  const m = partMatrix(p);
  const [hx, hy, hz] = [p.size[0] / 2, p.size[1] / 2, p.size[2] / 2];
  const out: V3[] = [];
  for (let c = 0; c < 8; c++) out.push(apply(m, [c & 1 ? hx : -hx, c & 2 ? hy : -hy, c & 4 ? hz : -hz]));
  return out;
}

/** Conservative object-space bounds (unscaled, ungrounded) from the parts' size boxes. */
export function shapesBounds(parts: ReadonlyArray<Pick<ShapePart, "at" | "rot" | "size">>): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) for (const v of partCorners(p)) for (let k = 0; k < 3; k++) (min[k] = Math.min(min[k]!, v[k]!)), (max[k] = Math.max(max[k]!, v[k]!));
  return { min, max };
}

function materialFor(p: ShapePart): { key: string; def: MaterialDef; tint: string } {
  const hex = p.color.slice(1).toLowerCase();
  switch (p.mat) {
    case "glossy":
      return { key: "shape-glossy", def: { slot: "baseColour", colour: "#FFFFFF", roughness: 0.3, metalness: 0 }, tint: p.color };
    case "metal":
      return { key: "shape-metal", def: { slot: "baseColour", colour: "#FFFFFF", roughness: 0.35, metalness: 0.85 }, tint: p.color };
    case "glass":
      return { key: `glass-${hex}`, def: { slot: null, colour: p.color, roughness: 0.1, metalness: 0, opacity: 0.45 }, tint: "#FFFFFF" };
    case "glow":
      return { key: `glow-${hex}`, def: { slot: null, colour: p.color, roughness: 1, metalness: 0, emissive: { colour: p.color, intensity: 1.6 } }, tint: "#FFFFFF" };
    default:
      return { key: "shape-matte", def: { slot: "baseColour", colour: "#FFFFFF", roughness: 0.85, metalness: 0 }, tint: p.color };
  }
}

/** One primitive centred on the origin with full extents `s`, in the builder's current frame. */
function primitive(b: MeshBuilder, kind: ShapeKind, s: readonly number[]): void {
  const [sx, sy, sz] = [s[0]!, s[1]!, s[2]!];
  switch (kind) {
    case "box":
      boxC(b, 0, 0, 0, sx, sy, sz);
      return;
    case "roundedBox":
      bevelBox(b, sx, sy, sz, Math.min(sx, sy, sz) * 0.2, -sy / 2);
      return;
    case "sphere":
      b.with(() => {
        b.scale(sx / 2, sy / 2, sz / 2);
        sphere(b, 1, b.seg(12, 6), b.seg(8, 4));
      });
      return;
    case "cylinder":
    case "cone":
      b.with(() => {
        b.scale(sx / 2, sy, sz / 2);
        cylinder(b, 1, kind === "cone" ? 0 : 1, 1, b.seg(14, 6), { y0: -0.5 });
      });
      return;
    case "capsule": {
      // Hemispherical ends (radius from the footprint, at most half the height) + straight middle.
      const r = Math.min(sy / 2, Math.max(sx, sz) / 2);
      const k = Math.max(2, b.seg(4, 2));
      const prof: V2[] = [];
      for (let i = 0; i <= k; i++) {
        const a = (Math.PI / 2) * (i / k);
        prof.push([i === 0 ? 0 : dsin(a), -sy / 2 + r * (1 - dcos(a))]);
      }
      for (let i = k; i >= 0; i--) {
        const a = (Math.PI / 2) * (i / k);
        prof.push([i === 0 ? 0 : dsin(a), sy / 2 - r * (1 - dcos(a))]);
      }
      const clean = prof.filter((q, i) => i === 0 || Math.abs(q[1] - prof[i - 1]![1]) > 1e-6 || Math.abs(q[0] - prof[i - 1]![0]) > 1e-6);
      b.with(() => {
        b.scale(sx / 2, 1, sz / 2);
        lathe(b, clean, b.seg(12, 6));
      });
      return;
    }
    case "torus": {
      // Ring in the x/y plane (a wheel facing front): [outer diameter, outer diameter, thickness].
      const r = Math.min(sz / 2, sx / 2 * 0.9);
      const R = Math.max(sx / 2 - r, r * 0.3);
      b.with(() => {
        b.scale(1, sy / sx, 1);
        torus(b, R, r, b.seg(18, 8), b.seg(8, 4));
      });
      return;
    }
    case "wedge":
      // Ramp: full height at the back (-z), zero at the front (+z); width along x.
      b.with(() => {
        b.rotateY(Math.PI / 2);
        extrude(b, [[-sz / 2, -sy / 2], [sz / 2, -sy / 2], [sz / 2, sy / 2]], sx, -sx / 2);
      });
      return;
  }
}

function drawParts(b: MeshBuilder, parts: readonly ShapePart[]): void {
  for (const p of parts) {
    const m = materialFor(p);
    b.mat(m.key, m.def).colour(m.tint);
    b.with(() => {
      b.transform(partMatrix(p));
      primitive(b, p.shape, p.size);
    });
  }
}

/** Box-compound collision proxy: one oriented box (12 triangles) per solid part, in root space. */
function compoundBoxes(parts: readonly ShapePart[], frame: Mat): { positions: number[]; indices: number[] } {
  const positions: number[] = [];
  const indices: number[] = [];
  // Corner index = x | y<<1 | z<<2; outward-facing quads.
  const faces = [[0, 2, 6, 4], [1, 5, 7, 3], [0, 4, 5, 1], [2, 3, 7, 6], [0, 1, 3, 2], [4, 6, 7, 5]];
  for (const p of parts) {
    if (!p.solid) continue;
    const base = positions.length / 3;
    for (const v of partCorners(p)) positions.push(...apply(frame, v));
    for (const [a, c, d, e] of faces) indices.push(base + a!, base + c!, base + d!, base + a!, base + d!, base + e!);
  }
  return { positions, indices };
}

export function buildShapes(p: ShapesParams, seed: number): AssetSpec {
  // Exact bounds of the unscaled geometry (a throwaway full-detail build) for grounding.
  const probe = new MeshBuilder(seed);
  drawParts(probe, p.parts);
  const raw = probe.build({ gradient: false });
  if (raw.indices.length === 0) throw new ProcgenError("invalidMesh", "the shapes produced no geometry");
  const lift = p.ground ? -raw.bounds.min[1] * p.scale : 0;
  const frame = mul(translation(0, lift, 0), scaling(p.scale, p.scale, p.scale));
  const solidParts = p.parts.filter((x) => x.solid);
  const hull = solidParts.length ? compoundBoxes(p.parts, frame) : null;
  return {
    root: {
      name: p.name,
      type: "prop",
      mesh: (b) => {
        b.transform(frame);
        drawParts(b, p.parts);
      },
      gradient: false,
      collision: hull ? { shape: { kind: "meshProxy", mesh: "key:parts" }, mode: "solid", friction: 0.6 } : "auto",
      tags: ["shapes", "low-poly"],
      extras: { shapes: { parts: p.parts.length, scale: p.scale } },
    },
    parts: [],
    ...(hull ? { collisionMeshes: { parts: hull } } : {}),
  };
}

export const shapesRecipe = defineRecipe({
  kind: "shapes",
  version: 1,
  title: "Primitive composition",
  description: "Any object modelled from up to 40 primitive parts (box, roundedBox, sphere, cylinder, cone, capsule, torus, wedge) with size, position, rotation, colour and material; one entity with LODs and a box-compound collider.",
  tags: ["shapes", "primitives", "custom", "object", "prop", "model"],
  budgetClass: "prop",
  params: ShapesParams,
  build: (p, seed) => buildShapes(p, seed),
  examples: {
    banana: {
      name: "Banana",
      parts: [
        { shape: "capsule", size: [0.2, 0.55, 0.2], at: [-0.22, 0.2, 0], rot: [0, 0, 55], color: "#F2D33C" },
        { shape: "capsule", size: [0.22, 0.5, 0.22], at: [0.02, 0.12, 0], rot: [0, 0, 90], color: "#F4D63F" },
        { shape: "capsule", size: [0.2, 0.55, 0.2], at: [0.26, 0.2, 0], rot: [0, 0, 125], color: "#F2D33C" },
        { shape: "cylinder", size: [0.05, 0.1, 0.05], at: [-0.46, 0.38, 0], rot: [0, 0, 35], color: "#6B4A2B" },
      ],
    },
    snowman: {
      name: "Snowman",
      parts: [
        { shape: "sphere", size: [1.2, 1.1, 1.2], at: [0, 0.55, 0], color: "#F4F8FF" },
        { shape: "sphere", size: [0.85, 0.8, 0.85], at: [0, 1.4, 0], color: "#F4F8FF" },
        { shape: "sphere", size: [0.6, 0.58, 0.6], at: [0, 2.0, 0], color: "#F4F8FF" },
        { shape: "cone", size: [0.1, 0.35, 0.1], at: [0, 2.0, 0.42], rot: [90, 0, 0], color: "#F28C28" },
        { shape: "cylinder", size: [0.5, 0.4, 0.5], at: [0, 2.45, 0], color: "#222222", mat: "glossy" },
      ],
    },
  },
});
