/**
 * CPU-only preview renderer (pure TypeScript, no DOM/Node APIs): orthographic camera, flat
 * shading with a warm sun + hemisphere ambient (spec 10.4 look), z-buffer, 2x supersampling,
 * violet ground shadow and a soft silhouette outline. Used for thumbnails, the contact sheet and
 * the worker's preview images. Not part of deterministic generation (it may use Math.pow).
 */
import { type Mat, IDENTITY, apply, fromTRS, mul } from "../mesh/matrix.js";
import type { MeshData, V3 } from "../mesh/types.js";
import { hexToRgb } from "../util/colour.js";
import { evaluateClip, type RestPose } from "../recipes/animation.js";
import type { BuiltAsset } from "../recipes/types.js";

export interface PreviewItem {
  mesh: MeshData;
  matrix: Readonly<Mat>;
  /** RGB multiplier (instance tint). */
  tint?: readonly number[];
  /** Ground-plane stand-in: receives the projected shadow and casts none (preview staging only). */
  receiver?: boolean;
}

export interface PreviewCamera {
  /** Degrees; 0 looks from +Z towards -Z, 90 from +X. */
  yawDeg: number;
  /** Degrees above the horizon. */
  pitchDeg: number;
  /** Extra margin fraction around the fitted bounds (default 0.08). */
  margin?: number;
}

export interface PreviewOptions {
  /** Top and bottom background colours (`#hex`); `null` = transparent. */
  background?: [string, string] | null;
  /** Direction towards the sun (world). */
  sun?: V3;
  sunColour?: string;
  skyColour?: string;
  groundColour?: string;
  shadow?: boolean;
  outline?: boolean;
  supersample?: number;
  /** Alpha-blend materials with `opacity` < 1 (back to front) instead of drawing them opaque. Default off. */
  translucency?: boolean;
}

export interface PreviewImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const DEFAULT_OPTS: Required<Omit<PreviewOptions, "background">> & { background: [string, string] | null } = {
  background: ["#FFE3C4", "#F6B98E"],
  sun: [0.25, 0.72, 0.65],
  sunColour: "#FFE2C0",
  skyColour: "#C8B8EC",
  groundColour: "#E0A080",
  shadow: true,
  outline: true,
  supersample: 2,
  translucency: false,
};

function srgbToLin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linToSrgb(c: number): number {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function norm(v: readonly number[]): V3 {
  const l = Math.sqrt(v[0]! * v[0]! + v[1]! * v[1]! + v[2]! * v[2]!) || 1;
  return [v[0]! / l, v[1]! / l, v[2]! / l];
}

/** Render meshes to RGBA. `size` is the output edge in pixels (square) or [w, h]. */
export function renderPreview(items: readonly PreviewItem[], camera: PreviewCamera, size: number | [number, number], options: PreviewOptions = {}): PreviewImage {
  const o = { ...DEFAULT_OPTS, ...options };
  const [W, H] = typeof size === "number" ? [size, size] : size;
  const ss = Math.max(1, Math.floor(o.supersample));
  const w = W * ss, h = H * ss;
  const yaw = (camera.yawDeg * Math.PI) / 180;
  const pitch = (camera.pitchDeg * Math.PI) / 180;
  const back: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)]; // towards camera
  const right = norm([Math.cos(yaw), 0, -Math.sin(yaw)]);
  const up = norm([back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]]);
  const sun = norm(o.sun);
  const sunC = hexToRgb(o.sunColour).map(srgbToLin);
  const skyC = hexToRgb(o.skyColour).map(srgbToLin);
  const gndC = hexToRgb(o.groundColour).map(srgbToLin);

  // Transform all vertices once; collect bounds in view space.
  type Tri = { p: [V3, V3, V3]; c: V3; a: number; recv: boolean };
  const tris: Tri[] = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, groundY = Infinity;
  const world: V3[] = [];
  for (const it of items) {
    const m = it.mesh;
    const tint = it.tint ?? [1, 1, 1];
    for (const g of m.groups) {
      const mat = m.materials[g.material]!;
      const base = hexToRgb(mat.colour);
      const emiss = mat.emissive ? Math.min(1, mat.emissive.intensity / 1.5) : 0;
      const alpha = o.translucency && mat.opacity !== undefined ? Math.max(0, Math.min(1, mat.opacity)) : 1;
      for (let i = g.indexStart; i < g.indexStart + g.indexCount; i += 3) {
        const pts: V3[] = [];
        for (let k = 0; k < 3; k++) {
          const vi = m.indices[i + k]!;
          const p = apply(it.matrix, [m.positions[vi * 3]!, m.positions[vi * 3 + 1]!, m.positions[vi * 3 + 2]!]);
          pts.push(p);
          world.push(p);
        }
        const vi = m.indices[i]!;
        const col: V3 = [
          srgbToLin((base[0] * m.colours[vi * 4]! * (tint[0] ?? 1)) / 255),
          srgbToLin((base[1] * m.colours[vi * 4 + 1]! * (tint[1] ?? 1)) / 255),
          srgbToLin((base[2] * m.colours[vi * 4 + 2]! * (tint[2] ?? 1)) / 255),
        ];
        // world normal from the triangle itself (robust to any transform)
        const e1 = [pts[1]![0] - pts[0]![0], pts[1]![1] - pts[0]![1], pts[1]![2] - pts[0]![2]];
        const e2 = [pts[2]![0] - pts[0]![0], pts[2]![1] - pts[0]![1], pts[2]![2] - pts[0]![2]];
        const n = norm([e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!]);
        const ndl = Math.max(0, n[0] * sun[0] + n[1] * sun[1] + n[2] * sun[2]);
        const hemi = 0.5 + 0.5 * n[1];
        const lit: V3 = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          const amb = (skyC[k]! * hemi + gndC[k]! * (1 - hemi)) * 0.7;
          const l = amb + sunC[k]! * ndl * 0.95;
          lit[k] = col[k]! * (l * (1 - emiss) + 1.15 * emiss);
        }
        tris.push({ p: pts as [V3, V3, V3], c: lit, a: alpha, recv: it.receiver === true });
      }
    }
  }
  for (const p of world) {
    const x = p[0] * right[0] + p[1] * right[1] + p[2] * right[2];
    const y = p[0] * up[0] + p[1] * up[1] + p[2] * up[2];
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    groundY = Math.min(groundY, p[1]);
  }
  // Shadow points projected onto the ground plane count towards the fit too.
  const shadowDir: V3 = [-sun[0] / Math.max(0.2, sun[1]), -1, -sun[2] / Math.max(0.2, sun[1])];
  if (o.shadow && world.length) {
    for (const p of world) {
      const t = p[1] - groundY;
      const q: V3 = [p[0] + shadowDir[0] * t, groundY, p[2] + shadowDir[2] * t];
      const x = q[0] * right[0] + q[1] * right[1] + q[2] * right[2];
      const y = q[0] * up[0] + q[1] * up[1] + q[2] * up[2];
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = -1;
    maxX = 1;
    minY = -1;
    maxY = 1;
  }
  const margin = camera.margin ?? 0.08;
  const spanX = (maxX - minX) * (1 + 2 * margin) || 1;
  const spanY = (maxY - minY) * (1 + 2 * margin) || 1;
  const scale = Math.min(w / spanX, h / spanY);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const toScreen = (p: V3): V3 => {
    const x = p[0] * right[0] + p[1] * right[1] + p[2] * right[2];
    const y = p[0] * up[0] + p[1] * up[1] + p[2] * up[2];
    const z = p[0] * back[0] + p[1] * back[1] + p[2] * back[2];
    return [w / 2 + (x - cx) * scale, h / 2 - (y - cy) * scale, z];
  };

  const colour = new Float32Array(w * h * 3);
  const depth = new Float32Array(w * h).fill(-Infinity);
  const covered = new Uint8Array(w * h);
  const shadow = new Uint8Array(w * h);

  const raster = (a: V3, b: V3, c: V3, fn: (idx: number, z: number) => void): void => {
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area) < 1e-9) return;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        const w0 = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) / area;
        const w1 = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        fn(y * w + x, w0 * a[2] + w1 * b[2] + w2 * c[2]);
      }
    }
  };

  if (o.shadow) {
    for (const t of tris) {
      if (t.recv || t.a < 0.5) continue;
      const q = t.p.map((p) => {
        const d = p[1] - groundY;
        return toScreen([p[0] + shadowDir[0] * d, groundY, p[2] + shadowDir[2] * d]);
      });
      raster(q[0]!, q[1]!, q[2]!, (i) => (shadow[i] = 1));
    }
  }
  const recvPix = new Uint8Array(w * h);
  const blended: { s: [V3, V3, V3]; t: Tri; z: number }[] = [];
  for (const t of tris) {
    const s = t.p.map(toScreen) as [V3, V3, V3];
    // back-face cull: screen-space winding (y down) — CCW in world appears CW on screen
    const area = (s[1][0] - s[0][0]) * (s[2][1] - s[0][1]) - (s[1][1] - s[0][1]) * (s[2][0] - s[0][0]);
    if (area >= 0) continue;
    if (t.a < 1) {
      blended.push({ s, t, z: (s[0][2] + s[1][2] + s[2][2]) / 3 });
      continue;
    }
    raster(s[0], s[1], s[2], (i, z) => {
      if (z > depth[i]!) {
        depth[i] = z;
        covered[i] = 1;
        recvPix[i] = t.recv ? 1 : 0;
        colour[i * 3] = t.c[0];
        colour[i * 3 + 1] = t.c[1];
        colour[i * 3 + 2] = t.c[2];
      }
    });
  }
  // Translucent overlay (premultiplied, linear), composited back to front over the opaque image.
  const over = blended.length ? new Float32Array(w * h * 4) : null;
  if (over) {
    blended.sort((p, q) => p.z - q.z);
    for (const { s, t } of blended) {
      raster(s[0], s[1], s[2], (i, z) => {
        if (z <= depth[i]!) return;
        const a = t.a;
        over[i * 4] = t.c[0] * a + over[i * 4]! * (1 - a);
        over[i * 4 + 1] = t.c[1] * a + over[i * 4 + 1]! * (1 - a);
        over[i * 4 + 2] = t.c[2] * a + over[i * 4 + 2]! * (1 - a);
        over[i * 4 + 3] = a + over[i * 4 + 3]! * (1 - a);
      });
    }
  }

  // Compose (supersampled) then downsample.
  const bgTop = o.background ? hexToRgb(o.background[0]) : null;
  const bgBot = o.background ? hexToRgb(o.background[1]) : null;
  const shadowTint = hexToRgb("#4A2E6E");
  const out = new Uint8Array(W * H * 4);
  const outline = hexToRgb("#2A1B4E");
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      let r = 0, g = 0, bl = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = X * ss + sx, y = Y * ss + sy;
          const i = y * w + x;
          let cr: number, cg: number, cb: number, ca = 1;
          if (covered[i]) {
            cr = linToSrgb(colour[i * 3]!);
            cg = linToSrgb(colour[i * 3 + 1]!);
            cb = linToSrgb(colour[i * 3 + 2]!);
            if (recvPix[i] && shadow[i]) {
              cr = cr * 0.62 + shadowTint[0] * 0.38 * 0.6;
              cg = cg * 0.62 + shadowTint[1] * 0.38 * 0.6;
              cb = cb * 0.62 + shadowTint[2] * 0.38 * 0.6;
            }
            if (o.outline && !recvPix[i]) {
              const edge = [i - 1, i + 1, i - w, i + w].some((j) => j >= 0 && j < w * h && (!covered[j] || Math.abs(depth[j]! - depth[i]!) > (maxX - minX) * 0.04));
              if (edge) {
                cr = cr * 0.55 + outline[0] * 0.45;
                cg = cg * 0.55 + outline[1] * 0.45;
                cb = cb * 0.55 + outline[2] * 0.45;
              }
            }
          } else if (bgTop && bgBot) {
            const t = y / h;
            cr = bgTop[0] + (bgBot[0] - bgTop[0]) * t;
            cg = bgTop[1] + (bgBot[1] - bgTop[1]) * t;
            cb = bgTop[2] + (bgBot[2] - bgTop[2]) * t;
            if (shadow[i]) {
              cr = cr * 0.62 + shadowTint[0] * 0.38 * 0.6;
              cg = cg * 0.62 + shadowTint[1] * 0.38 * 0.6;
              cb = cb * 0.62 + shadowTint[2] * 0.38 * 0.6;
            }
          } else {
            cr = cg = cb = 0;
            ca = shadow[i] ? 0.35 : 0;
          }
          if (over && over[i * 4 + 3]! > 0) {
            const oa = over[i * 4 + 3]!;
            if (ca === 0) {
              // translucent over a transparent background
              cr = linToSrgb(over[i * 4]! / oa);
              cg = linToSrgb(over[i * 4 + 1]! / oa);
              cb = linToSrgb(over[i * 4 + 2]! / oa);
              ca = oa;
            } else {
              cr = linToSrgb(over[i * 4]! + srgbToLin(cr) * (1 - oa));
              cg = linToSrgb(over[i * 4 + 1]! + srgbToLin(cg) * (1 - oa));
              cb = linToSrgb(over[i * 4 + 2]! + srgbToLin(cb) * (1 - oa));
            }
          }
          r += cr * ca;
          g += cg * ca;
          bl += cb * ca;
          a += ca;
        }
      }
      const n = ss * ss;
      const o4 = (Y * W + X) * 4;
      const inv = a > 0 ? 1 / a : 0;
      out[o4] = Math.round(r * inv * 255);
      out[o4 + 1] = Math.round(g * inv * 255);
      out[o4 + 2] = Math.round(bl * inv * 255);
      out[o4 + 3] = Math.round((a / n) * 255);
    }
  }
  return { width: W, height: H, rgba: out };
}

/** Flatten a built asset into world-space preview items (optionally posed by an animation clip at time t). */
export function previewItemsFromBuilt(built: BuiltAsset, opts: { lod?: number; clip?: string; time?: number; instances?: boolean } = {}): PreviewItem[] {
  const lod = opts.lod ?? 0;
  let pose: Record<string, RestPose> = {};
  if (opts.clip) {
    const clip = built.animations.find((a) => a.name === opts.clip);
    if (clip) pose = evaluateClip(clip, built.rest, opts.time ?? 0);
  }
  const world = new Map<string, Mat>();
  const items: PreviewItem[] = [];
  for (const p of built.parts) {
    const r = pose[p.key] ?? built.rest[p.key]!;
    const local: Mat = p.key === "root" ? IDENTITY.slice() : fromTRS(r.translation, r.rotation, r.scale);
    const m = p.parent ? mul(world.get(p.parent)!, local) : local;
    world.set(p.key, m);
    const mesh = levelOf(built, p.key, lod);
    if (mesh && mesh.indices.length) items.push({ mesh, matrix: m });
  }
  if (opts.instances !== false) {
    for (const ib of built.instances) {
      const mesh = levelOf(built, ib.mesh, lod)!;
      for (let i = 0; i < ib.count; i++) {
        const o = i * 8;
        const t = ib.transforms;
        const s = t[o + 7]!;
        items.push({
          mesh,
          matrix: fromTRS([t[o]!, t[o + 1]!, t[o + 2]!], [t[o + 3]!, t[o + 4]!, t[o + 5]!, t[o + 6]!], [s, s, s]),
          tint: [ib.tints[i * 3]! / 255, ib.tints[i * 3 + 1]! / 255, ib.tints[i * 3 + 2]! / 255],
        });
      }
    }
  }
  return items;
}

/** Mesh of `key` at `lod`, clamped to the coarsest level the asset has (assets may ship 1-3 levels). */
function levelOf(built: BuiltAsset, key: string, lod: number): MeshData | undefined {
  const levels = built.lods[key];
  return levels && levels.length ? levels[Math.max(0, Math.min(lod, levels.length - 1))] : built.meshes[key];
}
