/**
 * Read a validated GLB scene into a flat, world-space triangle soup with per-vertex sRGB colours:
 * node hierarchy (matrix or TRS), strided / normalised accessors, TRIANGLES / STRIP / FAN modes,
 * material base colour x COLOR_0 x baked PNG texture (TEXCOORD_0). Every access is bounds-checked
 * (throws `glbAccessorOutOfBounds`), so this is safe on hostile files even if validation was skipped.
 * Names, extras and other metadata are never read except as data in counts.
 */
import { WorkerError } from "../runtime/errors.js";
import { type DecodedImage, PngDecodeError, decodePng, imageInfo, sampleImage } from "./image.js";

type Json = Record<string, unknown>;
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export interface SoupMaterial {
  /** sRGB `#RRGGBB` base colour. */
  colour: string;
  roughness: number;
  metalness: number;
  textured: boolean;
  textureBaked: boolean;
}

export interface Soup {
  /** 9 floats per triangle (world space). */
  positions: Float32Array;
  /** 12 bytes per triangle: sRGB RGBA8 per vertex (material colour already applied). */
  colours: Uint8Array;
  /** Material index per triangle. */
  material: Uint16Array;
  materials: SoupMaterial[];
  triangles: number;
  warnings: string[];
}

const COMP: Record<number, { size: number; read: (dv: DataView, o: number) => number; norm: number }> = {
  5120: { size: 1, read: (d, o) => d.getInt8(o), norm: 127 },
  5121: { size: 1, read: (d, o) => d.getUint8(o), norm: 255 },
  5122: { size: 2, read: (d, o) => d.getInt16(o, true), norm: 32767 },
  5123: { size: 2, read: (d, o) => d.getUint16(o, true), norm: 65535 },
  5125: { size: 4, read: (d, o) => d.getUint32(o, true), norm: 4294967295 },
  5126: { size: 4, read: (d, o) => d.getFloat32(o, true), norm: 1 },
};
const NCOMP: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function oob(msg: string): never {
  throw new WorkerError("glbAccessorOutOfBounds", msg);
}

interface Acc {
  count: number;
  comps: number;
  get(i: number, c: number): number;
}

function linToSrgb8(c: number): number {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function quatMat(t: number[], q: number[], s: number[]): number[] {
  const [x, y, z, w] = q as [number, number, number, number];
  const l = Math.hypot(x, y, z, w) || 1;
  const qx = x / l, qy = y / l, qz = z / l, qw = w / l;
  const [sx, sy, sz] = s as [number, number, number];
  return [
    (1 - 2 * (qy * qy + qz * qz)) * sx, 2 * (qx * qy + qz * qw) * sx, 2 * (qx * qz - qy * qw) * sx, 0,
    2 * (qx * qy - qz * qw) * sy, (1 - 2 * (qx * qx + qz * qz)) * sy, 2 * (qy * qz + qx * qw) * sy, 0,
    2 * (qx * qz + qy * qw) * sz, 2 * (qy * qz - qx * qw) * sz, (1 - 2 * (qx * qx + qy * qy)) * sz, 0,
    t[0]!, t[1]!, t[2]!, 1,
  ];
}
function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}

export interface ReadOptions {
  maxTriangles: number;
  maxTextureDimension: number;
  bakeTextures: boolean;
}

export function readGlbScene(bytes: Uint8Array, o: ReadOptions): Soup {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new WorkerError("glbInvalid", "not a GLB");
  if (dv.getUint32(8, true) > bytes.byteLength) throw new WorkerError("glbTruncated", "GLB is truncated");
  let off = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  while (off + 8 <= bytes.byteLength) {
    const len = dv.getUint32(off, true);
    const type = dv.getUint32(off + 4, true);
    if (off + 8 + len > bytes.byteLength) throw new WorkerError("glbTruncated", "GLB chunk overruns the file");
    const body = bytes.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a && !json) {
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body).replace(/[\s\u0000]+$/, "")) as Json;
      } catch {
        throw new WorkerError("glbInvalid", "GLB JSON chunk does not parse");
      }
    } else if (type === 0x004e4942 && !bin) bin = body;
    off += 8 + len;
  }
  if (!json) throw new WorkerError("glbInvalid", "GLB has no JSON chunk");
  const warnings: string[] = [];
  const buffers = arr(json["buffers"]);
  for (const b of buffers) if (b["uri"] !== undefined) throw new WorkerError(String(b["uri"]).startsWith("data:") ? "glbUnsupported" : "glbExternalUri", "GLB buffers must be embedded in the BIN chunk");
  const views = arr(json["bufferViews"]);
  const accessors = arr(json["accessors"]);
  const binBytes = bin ?? new Uint8Array(0);

  const viewBytes = (vi: number): { bytes: Uint8Array; stride: number | undefined } => {
    const v = views[vi];
    if (!v) oob(`bufferView ${vi} missing`);
    if ((num(v["buffer"]) ?? -1) !== 0) oob(`bufferView ${vi} does not reference the BIN buffer`);
    const vo = num(v["byteOffset"]) ?? 0;
    const vl = num(v["byteLength"]) ?? -1;
    if (vo < 0 || vl <= 0 || vo + vl > binBytes.byteLength) oob(`bufferView ${vi} exceeds the BIN chunk`);
    return { bytes: binBytes.subarray(vo, vo + vl), stride: num(v["byteStride"]) };
  };

  const accCache = new Map<number, Acc>();
  const acc = (ai: number, normalizedDefault = false): Acc => {
    const hit = accCache.get(ai);
    if (hit) return hit;
    const a = accessors[ai];
    if (!a) oob(`accessor ${ai} missing`);
    if (a["sparse"] !== undefined) throw new WorkerError("glbUnsupported", `accessor ${ai} is sparse`);
    const ct = COMP[num(a["componentType"]) ?? -1];
    const comps = NCOMP[String(a["type"])];
    const count = num(a["count"]) ?? -1;
    if (!ct || !comps || count < 0) throw new WorkerError("glbInvalid", `accessor ${ai} has an invalid type`);
    const bvi = num(a["bufferView"]);
    if (bvi === undefined) {
      const zero: Acc = { count, comps, get: () => 0 };
      accCache.set(ai, zero);
      return zero;
    }
    const { bytes: vb, stride: s } = viewBytes(bvi);
    const elem = ct.size * comps;
    const stride = s ?? elem;
    const ao = num(a["byteOffset"]) ?? 0;
    if (ao < 0 || stride < elem || (count > 0 && ao + stride * (count - 1) + elem > vb.byteLength)) oob(`accessor ${ai} is out of bounds of its bufferView`);
    const d = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
    const norm = a["normalized"] === true || normalizedDefault;
    const r: Acc = {
      count,
      comps,
      get: (i, c) => {
        const v = ct.read(d, ao + i * stride + c * ct.size);
        return norm && ct.norm !== 1 ? Math.max(v / ct.norm, -1) : v;
      },
    };
    accCache.set(ai, r);
    return r;
  };

  // Textures (PNG decoded on demand, bounded by maxTextureDimension).
  const images = arr(json["images"]);
  const textures = arr(json["textures"]);
  const decoded = new Map<number, DecodedImage | null>();
  const imageFor = (texIndex: number): DecodedImage | null => {
    const t = textures[texIndex];
    const src = t ? num(t["source"]) : undefined;
    if (src === undefined) return null;
    if (decoded.has(src)) return decoded.get(src)!;
    let img: DecodedImage | null = null;
    const im = images[src];
    const bvi = im ? num(im["bufferView"]) : undefined;
    if (bvi !== undefined) {
      const b = viewBytes(bvi).bytes;
      const info = imageInfo(b);
      if (info.width !== null && info.height !== null && Math.max(info.width, info.height) > o.maxTextureDimension) {
        throw new WorkerError("textureTooLarge", `texture image ${src} is ${info.width}x${info.height} (limit ${o.maxTextureDimension})`, {
          details: { image: src, width: info.width, height: info.height, limit: o.maxTextureDimension },
          hint: "re-export the model with textures at or below the limit (no pure-JS resampler is shipped)",
        });
      }
      if (info.mime === "image/png") {
        try {
          img = decodePng(b, o.maxTextureDimension);
        } catch (e) {
          warnings.push(`texture ${src}: ${e instanceof PngDecodeError ? e.message : "decode failed"}; base colour used`);
        }
      } else warnings.push(`texture ${src} is ${info.mime ?? "an unknown format"}; JPEG/other pixels are not decoded, base colour used`);
    }
    decoded.set(src, img);
    return img;
  };

  const mats = arr(json["materials"]);
  const materials: SoupMaterial[] = mats.map((m) => {
    const p = (m["pbrMetallicRoughness"] ?? {}) as Json;
    const f = Array.isArray(p["baseColorFactor"]) ? (p["baseColorFactor"] as unknown[]).map((x) => (typeof x === "number" ? Math.max(0, Math.min(1, x)) : 1)) : [1, 1, 1, 1];
    const hex = `#${[0, 1, 2].map((k) => linToSrgb8(f[k] ?? 1).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
    return {
      colour: hex,
      roughness: Math.max(0, Math.min(1, num(p["roughnessFactor"]) ?? 1)),
      metalness: Math.max(0, Math.min(1, num(p["metallicFactor"]) ?? 1)),
      textured: p["baseColorTexture"] !== undefined,
      textureBaked: false,
    };
  });
  const defaultMat = materials.length;
  materials.push({ colour: "#CCCCCC", roughness: 0.8, metalness: 0, textured: false, textureBaked: false });

  const outPos: number[] = [];
  const outCol: number[] = [];
  const outMat: number[] = [];
  const nodes = arr(json["nodes"]);
  const meshes = arr(json["meshes"]);
  const scenes = arr(json["scenes"]);
  const roots = (scenes[num(json["scene"]) ?? 0]?.["nodes"] as unknown[] | undefined) ?? nodes.map((_, i) => i).filter((i) => !nodes.some((n) => arr(n["children"]).includes(i as never)));
  const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let tris = 0;
  const visiting = new Set<number>();

  const emitPrimitive = (p: Json, world: number[]) => {
    const mode = num(p["mode"]) ?? 4;
    if (mode !== 4 && mode !== 5 && mode !== 6) {
      warnings.push(`primitive with mode ${mode} (points/lines) skipped`);
      return;
    }
    const at = (p["attributes"] ?? {}) as Json;
    const pi = num(at["POSITION"]);
    if (pi === undefined) return;
    const pos = acc(pi);
    if (pos.comps !== 3) throw new WorkerError("glbInvalid", "POSITION must be VEC3");
    const ci = num(at["COLOR_0"]);
    const col = ci !== undefined ? acc(ci, true) : null;
    const ti = num(at["TEXCOORD_0"]);
    const uv = ti !== undefined ? acc(ti, true) : null;
    const mi = num(p["material"]);
    const matIndex = mi !== undefined && mi >= 0 && mi < mats.length ? mi : defaultMat;
    const mat = materials[matIndex]!;
    const matJson = mats[matIndex];
    let tex: DecodedImage | null = null;
    if (o.bakeTextures && mat.textured && matJson && uv) {
      const bct = ((matJson["pbrMetallicRoughness"] ?? {}) as Json)["baseColorTexture"] as Json | undefined;
      const texIndex = bct ? num(bct["index"]) : undefined;
      if (texIndex !== undefined) tex = imageFor(texIndex);
      if (tex) mat.textureBaked = true;
    } else if (mat.textured && matJson && !o.bakeTextures) {
      const bct = ((matJson["pbrMetallicRoughness"] ?? {}) as Json)["baseColorTexture"] as Json | undefined;
      const texIndex = bct ? num(bct["index"]) : undefined;
      if (texIndex !== undefined) imageFor(texIndex); // size check only
    }
    const ii = num(p["indices"]);
    let index: (k: number) => number;
    let n: number;
    if (ii !== undefined) {
      const ia = acc(ii);
      n = ia.count;
      index = (k) => ia.get(k, 0);
    } else {
      n = pos.count;
      index = (k) => k;
    }
    const triIdx = (t: number): [number, number, number] => {
      if (mode === 4) return [index(t * 3), index(t * 3 + 1), index(t * 3 + 2)];
      if (mode === 5) return t % 2 === 0 ? [index(t), index(t + 1), index(t + 2)] : [index(t + 1), index(t), index(t + 2)];
      return [index(0), index(t + 1), index(t + 2)];
    };
    const triCount = mode === 4 ? Math.floor(n / 3) : Math.max(0, n - 2);
    const baseRgb = [parseInt(mat.colour.slice(1, 3), 16), parseInt(mat.colour.slice(3, 5), 16), parseInt(mat.colour.slice(5, 7), 16)];
    for (let t = 0; t < triCount; t++) {
      if (++tris > o.maxTriangles) {
        throw new WorkerError("budgetTriangles", `input has more than ${o.maxTriangles} triangles`, { details: { limit: o.maxTriangles } });
      }
      const vs = triIdx(t);
      for (const v of vs) {
        if (!(v >= 0 && v < pos.count)) oob(`index ${v} out of range (${pos.count} vertices)`);
        const x = pos.get(v, 0), y = pos.get(v, 1), z = pos.get(v, 2);
        outPos.push(world[0]! * x + world[4]! * y + world[8]! * z + world[12]!, world[1]! * x + world[5]! * y + world[9]! * z + world[13]!, world[2]! * x + world[6]! * y + world[10]! * z + world[14]!);
        let r = 255, g = 255, b = 255, a = 255;
        if (col) {
          if (v >= col.count) oob("COLOR_0 shorter than POSITION");
          r = linToSrgb8(col.get(v, 0));
          g = linToSrgb8(col.get(v, 1));
          b = linToSrgb8(col.get(v, 2));
          a = col.comps === 4 ? Math.round(Math.max(0, Math.min(1, col.get(v, 3))) * 255) : 255;
        }
        if (tex && uv) {
          if (v >= uv.count) oob("TEXCOORD_0 shorter than POSITION");
          const s = sampleImage(tex, uv.get(v, 0), uv.get(v, 1));
          r = Math.round((r * s[0]) / 255);
          g = Math.round((g * s[1]) / 255);
          b = Math.round((b * s[2]) / 255);
        }
        // Material colour folded in: the soup's materials keep only finish (roughness/metalness).
        outCol.push(Math.round((r * baseRgb[0]!) / 255), Math.round((g * baseRgb[1]!) / 255), Math.round((b * baseRgb[2]!) / 255), a);
      }
      outMat.push(matIndex);
    }
  };

  const walk = (ni: number, parent: number[], depth: number) => {
    if (depth > 64) throw new WorkerError("glbInvalid", "node hierarchy too deep");
    if (visiting.has(ni)) throw new WorkerError("glbInvalid", "node cycle");
    const node = nodes[ni];
    if (!node) throw new WorkerError("glbInvalid", `node ${ni} out of range`);
    visiting.add(ni);
    const local = Array.isArray(node["matrix"]) && (node["matrix"] as unknown[]).length === 16
      ? (node["matrix"] as number[]).map((v) => (Number.isFinite(v) ? v : 0))
      : quatMat(
          Array.isArray(node["translation"]) ? (node["translation"] as number[]) : [0, 0, 0],
          Array.isArray(node["rotation"]) ? (node["rotation"] as number[]) : [0, 0, 0, 1],
          Array.isArray(node["scale"]) ? (node["scale"] as number[]) : [1, 1, 1],
        );
    const world = mul(parent, local);
    const mi = num(node["mesh"]);
    if (mi !== undefined) {
      const m = meshes[mi];
      if (!m) throw new WorkerError("glbInvalid", `mesh ${mi} out of range`);
      for (const p of arr(m["primitives"])) emitPrimitive(p, world);
    }
    for (const c of arr(node["children"]) as unknown as number[]) walk(c, world, depth + 1);
    visiting.delete(ni);
  };
  for (const r of roots) if (typeof r === "number") walk(r, IDENT, 0);
  if (json["skins"] !== undefined && arr(json["skins"]).length) warnings.push("skins are ignored (static bind pose exported)");
  if (arr(json["animations"]).length) warnings.push("animations are dropped");
  for (let i = 0; i < outPos.length; i++) if (!Number.isFinite(outPos[i]!)) throw new WorkerError("glbInvalid", "non-finite vertex position after transforms");
  return {
    positions: new Float32Array(outPos),
    colours: new Uint8Array(outCol),
    material: new Uint16Array(outMat),
    materials,
    triangles: outMat.length,
    warnings,
  };
}
