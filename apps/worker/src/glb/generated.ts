/**
 * Optimiser for AI-generated models (text/image-to-3D: Tripo, Rodin, Meshy...). Those arrive as ONE
 * dense, indexed, textured mesh (the Livepeer/Tripo test tractor: 1,463,656 triangles, 768,620
 * vertices, three 2048 px textures, 44.8 MB) normalised to a unit box. This module turns that into a
 * game asset without native code:
 *
 *   read (indexed, strided/normalised accessors, node transforms; bounds-checked)
 *   -> orient (z-up -> y-up, optional "longest horizontal axis along +Z" for vehicles)
 *   -> scale to the requested real-world size, base-centre pivot (min y = 0)
 *   -> textures: "bake" (default; the base-colour texture is sampled into per-vertex colours, which
 *      is what the PlayCanvas client renders today) or "keep" (the base-colour texture is resized to
 *      <= maxTextureSize and re-encoded as JPEG; TEXCOORD_0 is kept)
 *   -> weld by position (bake mode; seams only matter for UVs) and simplify with meshoptimizer
 *      (attribute-aware quadric simplification; looser errors, then sloppy, until the budget holds)
 *   -> compact, smooth normals, bounds, re-export as a small extension-free GLB.
 *
 * Normal / occlusion-roughness-metalness maps are dropped (the client's house material does not use
 * them). Pure functions: the worker tool wraps them with budgets, steps and output files.
 */
import { MeshoptSimplifier } from "meshoptimizer";
import { decode as decodeJpegRaw, encode as encodeJpegRaw } from "jpeg-js";
import { type MeshData, writeGlb } from "@buildparty/procgen";
import { WorkerError } from "../runtime/errors.js";
import { type DecodedImage, decodePng, imageInfo } from "./image.js";

type Json = Record<string, unknown>;
type V3 = [number, number, number];
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

export interface IndexedScene {
  /** xyz per vertex, world space (node transforms applied). */
  positions: Float32Array;
  /** uv per vertex (0,0 where a primitive has no TEXCOORD_0). */
  uvs: Float32Array;
  indices: Uint32Array;
  /** Material index per vertex (-1 = default material). */
  vertexMaterial: Int16Array;
  materials: Array<{ factor: [number, number, number, number]; image: number | null; roughness: number; metalness: number }>;
  images: Array<{ bytes: Uint8Array; mime: "image/png" | "image/jpeg" | null }>;
  warnings: string[];
}

const COMP: Record<number, { size: number; get: (dv: DataView, o: number) => number; norm: number }> = {
  5120: { size: 1, get: (d, o) => d.getInt8(o), norm: 127 },
  5121: { size: 1, get: (d, o) => d.getUint8(o), norm: 255 },
  5122: { size: 2, get: (d, o) => d.getInt16(o, true), norm: 32767 },
  5123: { size: 2, get: (d, o) => d.getUint16(o, true), norm: 65535 },
  5125: { size: 4, get: (d, o) => d.getUint32(o, true), norm: 4294967295 },
  5126: { size: 4, get: (d, o) => d.getFloat32(o, true), norm: 1 },
};
const NCOMP: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function oob(msg: string): never {
  throw new WorkerError("glbAccessorOutOfBounds", msg);
}

function chunks(bytes: Uint8Array): { json: Json; bin: Uint8Array | null } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new WorkerError("glbInvalid", "not a GLB");
  let off = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  while (off + 8 <= bytes.byteLength) {
    const len = dv.getUint32(off, true);
    const type = dv.getUint32(off + 4, true);
    if (off + 8 + len > bytes.byteLength) oob("chunk overruns file");
    const body = bytes.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a && !json) json = JSON.parse(new TextDecoder().decode(body).replace(/[\s\u0000]+$/, "")) as Json;
    else if (type === 0x004e4942 && !bin) bin = body;
    off += 8 + len;
  }
  if (!json) throw new WorkerError("glbInvalid", "missing JSON chunk");
  return { json, bin };
}

/** Read accessor `i` into a Float32Array (normalised ints mapped to [0,1] / [-1,1] when `normalized`). */
function readFloats(json: Json, bin: Uint8Array, i: number, want: number): Float32Array {
  const a = arr(json["accessors"])[i] ?? oob(`accessor ${i} missing`);
  const comps = NCOMP[String(a["type"])] ?? oob(`accessor ${i} type`);
  if (comps !== want) oob(`accessor ${i} has ${comps} components, expected ${want}`);
  const c = COMP[num(a["componentType"]) ?? -1] ?? oob(`accessor ${i} componentType`);
  const count = num(a["count"]) ?? oob(`accessor ${i} count`);
  const out = new Float32Array(count * comps);
  const bvi = num(a["bufferView"]);
  if (bvi === undefined) return out;
  const bv = arr(json["bufferViews"])[bvi] ?? oob(`bufferView ${bvi} missing`);
  const base = (num(bv["byteOffset"]) ?? 0) + (num(a["byteOffset"]) ?? 0);
  const stride = num(bv["byteStride"]) ?? c.size * comps;
  const viewEnd = (num(bv["byteOffset"]) ?? 0) + (num(bv["byteLength"]) ?? 0);
  if (count > 0 && base + stride * (count - 1) + c.size * comps > Math.min(viewEnd, bin.byteLength)) oob(`accessor ${i} out of bounds`);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const norm = a["normalized"] === true && c.norm !== 1 ? c.norm : 1;
  if (c.size === 4 && num(a["componentType"]) === 5126 && stride === 12 && comps === 3 && (bin.byteOffset + base) % 4 === 0) {
    out.set(new Float32Array(bin.buffer, bin.byteOffset + base, count * 3));
    return out;
  }
  for (let v = 0; v < count; v++) {
    const o = base + v * stride;
    for (let k = 0; k < comps; k++) out[v * comps + k] = c.get(dv, o + k * c.size) / norm;
  }
  return out;
}

function readIndices(json: Json, bin: Uint8Array, i: number, vertexCount: number): Uint32Array {
  const a = arr(json["accessors"])[i] ?? oob(`accessor ${i} missing`);
  const c = COMP[num(a["componentType"]) ?? -1] ?? oob(`accessor ${i} componentType`);
  if (![5121, 5123, 5125].includes(num(a["componentType"])!)) oob(`index accessor ${i} must be unsigned`);
  const count = num(a["count"]) ?? oob(`accessor ${i} count`);
  const bvi = num(a["bufferView"]) ?? oob(`index accessor ${i} has no bufferView`);
  const bv = arr(json["bufferViews"])[bvi] ?? oob(`bufferView ${bvi} missing`);
  const base = (num(bv["byteOffset"]) ?? 0) + (num(a["byteOffset"]) ?? 0);
  const viewEnd = (num(bv["byteOffset"]) ?? 0) + (num(bv["byteLength"]) ?? 0);
  if (base + c.size * count > Math.min(viewEnd, bin.byteLength)) oob(`index accessor ${i} out of bounds`);
  const out = new Uint32Array(count);
  if (c.size === 4 && (bin.byteOffset + base) % 4 === 0) out.set(new Uint32Array(bin.buffer, bin.byteOffset + base, count));
  else if (c.size === 2 && (bin.byteOffset + base) % 2 === 0) out.set(new Uint16Array(bin.buffer, bin.byteOffset + base, count));
  else {
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    for (let k = 0; k < count; k++) out[k] = c.get(dv, base + k * c.size);
  }
  for (let k = 0; k < count; k++) if (out[k]! >= vertexCount) oob(`index ${out[k]} >= vertex count ${vertexCount}`);
  return out;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}
function localMatrix(node: Json): number[] {
  if (Array.isArray(node["matrix"]) && node["matrix"].length === 16) return node["matrix"] as number[];
  const [tx, ty, tz] = (Array.isArray(node["translation"]) ? node["translation"] : [0, 0, 0]) as number[];
  const [x, y, z, w] = (Array.isArray(node["rotation"]) ? node["rotation"] : [0, 0, 0, 1]) as number[];
  const [sx, sy, sz] = (Array.isArray(node["scale"]) ? node["scale"] : [1, 1, 1]) as number[];
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!, 2 * (x! * y! + z! * w!) * sx!, 2 * (x! * z! - y! * w!) * sx!, 0,
    2 * (x! * y! - z! * w!) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, 2 * (y! * z! + x! * w!) * sy!, 0,
    2 * (x! * z! + y! * w!) * sz!, 2 * (y! * z! - x! * w!) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ];
}

/** Read every TRIANGLES primitive of the default scene into one indexed, world-space mesh. */
export function readIndexedScene(bytes: Uint8Array, o: { maxTriangles: number }): IndexedScene {
  const { json, bin } = chunks(bytes);
  if (!bin) throw new WorkerError("glbEmpty", "GLB has no BIN chunk");
  const warnings: string[] = [];
  const nodes = arr(json["nodes"]);
  const meshes = arr(json["meshes"]);
  const views = arr(json["bufferViews"]);
  const textures = arr(json["textures"]);
  const images: IndexedScene["images"] = arr(json["images"]).map((img) => {
    const bv = views[num(img["bufferView"]) ?? -1];
    if (!bv) return { bytes: new Uint8Array(0), mime: null };
    const off = num(bv["byteOffset"]) ?? 0;
    const len = num(bv["byteLength"]) ?? 0;
    if (off + len > bin.byteLength) oob("image bufferView out of bounds");
    const b = bin.subarray(off, off + len);
    return { bytes: b, mime: imageInfo(b).mime };
  });
  const materials: IndexedScene["materials"] = arr(json["materials"]).map((m) => {
    const pbr = (m["pbrMetallicRoughness"] ?? {}) as Json;
    const f = Array.isArray(pbr["baseColorFactor"]) && pbr["baseColorFactor"].length === 4 ? (pbr["baseColorFactor"] as number[]) : [1, 1, 1, 1];
    const tex = (pbr["baseColorTexture"] ?? null) as Json | null;
    const ti = tex ? num(tex["index"]) : undefined;
    const src = ti !== undefined ? num(textures[ti]?.["source"]) : undefined;
    if (tex && num(tex["texCoord"]) && num(tex["texCoord"])! > 0) warnings.push("baseColorTexture uses a texCoord other than 0 (sampled with TEXCOORD_0)");
    return { factor: [f[0]!, f[1]!, f[2]!, f[3]!], image: src !== undefined && images[src] && images[src]!.mime ? src : null, roughness: num(pbr["roughnessFactor"]) ?? 1, metalness: num(pbr["metallicFactor"]) ?? 1 };
  });
  const parts: Array<{ pos: Float32Array; uv: Float32Array | null; idx: Uint32Array; mat: number }> = [];
  let tris = 0;
  const sceneIdx = num(json["scene"]) ?? 0;
  const sceneNodes = arr(json["scenes"])[sceneIdx]?.["nodes"];
  const childSet = new Set(nodes.flatMap((n) => (Array.isArray(n["children"]) ? (n["children"] as number[]) : [])));
  const roots = Array.isArray(sceneNodes) ? (sceneNodes as number[]) : nodes.map((_, i) => i).filter((i) => !childSet.has(i));
  const visited = new Set<number>();
  const walk = (ni: number, parent: number[]): void => {
    if (visited.has(ni)) throw new WorkerError("glbInvalid", `node cycle at nodes[${ni}]`);
    visited.add(ni);
    const node = nodes[ni] ?? oob(`node ${ni} missing`);
    const world = mul(parent, localMatrix(node));
    const mi = num(node["mesh"]);
    if (mi !== undefined) {
      for (const p of arr(meshes[mi]?.["primitives"])) {
        const mode = num(p["mode"]) ?? 4;
        if (mode !== 4) {
          warnings.push(`primitive mode ${mode} skipped (triangles only)`);
          continue;
        }
        const attrs = (p["attributes"] ?? {}) as Json;
        const pi = num(attrs["POSITION"]);
        if (pi === undefined) continue;
        const pos = readFloats(json, bin, pi, 3);
        const vcount = pos.length / 3;
        const ui = num(attrs["TEXCOORD_0"]);
        const uv = ui !== undefined ? readFloats(json, bin, ui, 2) : null;
        if (uv && uv.length / 2 !== vcount) oob("TEXCOORD_0 count != POSITION count");
        const ii = num(p["indices"]);
        let idx: Uint32Array;
        if (ii !== undefined) idx = readIndices(json, bin, ii, vcount);
        else {
          idx = new Uint32Array(vcount - (vcount % 3));
          for (let k = 0; k < idx.length; k++) idx[k] = k;
        }
        tris += Math.floor(idx.length / 3);
        if (tris > o.maxTriangles) throw new WorkerError("budgetTriangles", `input has more than ${o.maxTriangles} triangles`);
        if (world.some((v, k) => v !== IDENTITY[k])) {
          for (let v = 0; v < vcount; v++) {
            const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
            pos[v * 3] = world[0]! * x + world[4]! * y + world[8]! * z + world[12]!;
            pos[v * 3 + 1] = world[1]! * x + world[5]! * y + world[9]! * z + world[13]!;
            pos[v * 3 + 2] = world[2]! * x + world[6]! * y + world[10]! * z + world[14]!;
          }
          // A mirroring transform flips winding.
          const det = world[0]! * (world[5]! * world[10]! - world[9]! * world[6]!) - world[4]! * (world[1]! * world[10]! - world[9]! * world[2]!) + world[8]! * (world[1]! * world[6]! - world[5]! * world[2]!);
          if (det < 0) for (let t = 0; t + 2 < idx.length; t += 3) [idx[t + 1], idx[t + 2]] = [idx[t + 2]!, idx[t + 1]!];
        }
        parts.push({ pos, uv, idx: idx.length % 3 ? idx.subarray(0, idx.length - (idx.length % 3)) : idx, mat: num(p["material"]) ?? -1 });
      }
    }
    for (const c of Array.isArray(node["children"]) ? (node["children"] as number[]) : []) walk(c, world);
  };
  for (const r of roots) if (typeof r === "number") walk(r, IDENTITY);
  if (json["skins"] !== undefined && arr(json["skins"]).length) warnings.push("skins are ignored (static bind pose)");
  if (json["animations"] !== undefined && arr(json["animations"]).length) warnings.push("animations are dropped");
  if (parts.length === 1) {
    const p = parts[0]!;
    return { positions: p.pos, uvs: p.uv ?? new Float32Array((p.pos.length / 3) * 2), indices: p.idx, vertexMaterial: new Int16Array(p.pos.length / 3).fill(p.mat), materials, images, warnings };
  }
  const V = parts.reduce((n, p) => n + p.pos.length / 3, 0);
  const I = parts.reduce((n, p) => n + p.idx.length, 0);
  const positions = new Float32Array(V * 3), uvs = new Float32Array(V * 2), indices = new Uint32Array(I), vertexMaterial = new Int16Array(V);
  let vo = 0, io = 0;
  for (const p of parts) {
    const n = p.pos.length / 3;
    positions.set(p.pos, vo * 3);
    if (p.uv) uvs.set(p.uv, vo * 2);
    vertexMaterial.fill(p.mat, vo, vo + n);
    for (let k = 0; k < p.idx.length; k++) indices[io + k] = p.idx[k]! + vo;
    vo += n;
    io += p.idx.length;
  }
  return { positions, uvs, indices, vertexMaterial, materials, images, warnings };
}

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

export function decodeImage(bytes: Uint8Array, maxDim: number): DecodedImage {
  const info = imageInfo(bytes);
  if (info.width !== null && info.height !== null && Math.max(info.width, info.height) > maxDim) throw new WorkerError("textureTooLarge", `texture is ${info.width}x${info.height} (limit ${maxDim})`);
  if (info.mime === "image/png") return decodePng(bytes, maxDim);
  if (info.mime === "image/jpeg") {
    const r = decodeJpegRaw(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: Math.ceil((maxDim * maxDim) / 1e6), maxMemoryUsageInMB: 512 });
    return { width: r.width, height: r.height, rgba: r.data };
  }
  throw new WorkerError("glbUnsupported", "texture is not PNG or JPEG");
}

/** Area-average downscale so the longest edge is <= maxEdge (power of two kept when the input is). */
export function downscale(img: DecodedImage, maxEdge: number): DecodedImage {
  const f = Math.max(img.width, img.height) / maxEdge;
  if (f <= 1) return img;
  const w = Math.max(1, Math.round(img.width / f));
  const h = Math.max(1, Math.round(img.height / f));
  const out = new Uint8Array(w * h * 4);
  const sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * img.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          r += img.rgba[i]!;
          g += img.rgba[i + 1]!;
          b += img.rgba[i + 2]!;
          a += img.rgba[i + 3]!;
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, rgba: out };
}

export function encodeJpeg(img: DecodedImage, quality = 85): Uint8Array {
  const r = encodeJpegRaw({ data: img.rgba, width: img.width, height: img.height }, quality);
  return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
}

/** Bilinear sample with REPEAT wrapping. Writes sRGB RGB(A) floats 0..255 into `out`. */
function sampleBilinear(img: DecodedImage, u: number, v: number, out: Float64Array): void {
  const fx = (u - Math.floor(u)) * img.width - 0.5;
  const fy = (v - Math.floor(v)) * img.height - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const W = img.width, H = img.height;
  const xa = ((x0 % W) + W) % W, xb = (xa + 1) % W, ya = ((y0 % H) + H) % H, yb = (ya + 1) % H;
  for (let c = 0; c < 4; c++) {
    const p00 = img.rgba[(ya * W + xa) * 4 + c]!, p10 = img.rgba[(ya * W + xb) * 4 + c]!;
    const p01 = img.rgba[(yb * W + xa) * 4 + c]!, p11 = img.rgba[(yb * W + xb) * 4 + c]!;
    out[c] = (p00 * (1 - tx) + p10 * tx) * (1 - ty) + (p01 * (1 - tx) + p11 * tx) * ty;
  }
}

const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linToSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

// ---------------------------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------------------------

export interface GeneratedOptions {
  /** Final height (m); or targetMaxExtent; neither = keep size. */
  targetHeight?: number;
  targetMaxExtent?: number;
  upAxis: "y" | "z";
  triangleBudget: number;
  textures: "bake" | "keep";
  /** Max edge of an output texture (keep mode) and of the decoded bake source after downscale. */
  maxTextureSize: number;
  /** Largest input texture edge accepted. */
  maxInputTextureSize: number;
  alignLongestAxis: "none" | "z";
  name: string;
  generator: string;
  extras?: Record<string, unknown>;
  /** Cancellation / time-budget hook, called between phases. */
  checkpoint?: () => void;
}

export interface GeneratedResult {
  glb: Uint8Array;
  bounds: { min: V3; max: V3 };
  scale: number;
  pivot: V3;
  rotatedYawDeg: number;
  trianglesBefore: number;
  trianglesAfter: number;
  verticesBefore: number;
  verticesWelded: number;
  verticesAfter: number;
  simplifyError: number;
  simplifyMethod: "meshoptimizer" | "meshoptimizer-sloppy" | "none";
  texture: { mode: "bake" | "keep" | "none"; width: number | null; height: number | null; bytes: number };
  droppedTextures: number;
  warnings: string[];
}

function simplifyToBudget(indices: Uint32Array, positions: Float32Array, attrs: Float32Array | null, attrStride: number, weights: number[], budget: number, checkpoint?: () => void): { indices: Uint32Array; error: number; method: GeneratedResult["simplifyMethod"] } {
  const target = budget * 3;
  if (indices.length <= target) return { indices, error: 0, method: "none" };
  // Measured on the 1.46M-triangle Tripo tractor: the quadric simplifier reaches 12k at error ~0.003
  // on the original indexed mesh (it handles UV seams itself). Position-welding first made it stall
  // at ~73k, and the "Prune" flag at a large error removed everything, so neither is used.
  // Looser errors continue from the partial result; "Permissive" and then sloppy are last resorts.
  const tries: Array<[number, Array<"Permissive">]> = [[0.02, []], [0.1, []], [1, []], [1, ["Permissive"]]];
  for (const [err, flags] of tries) {
    const [out, e] = attrs ? MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3, attrs, attrStride, weights, null, target, err, flags) : MeshoptSimplifier.simplify(indices, positions, 3, target, err, flags);
    checkpoint?.();
    if (out.length <= target && out.length > 0) return { indices: out, error: e, method: "meshoptimizer" };
    if (out.length > 0) indices = out;
  }
  const [s, e] = MeshoptSimplifier.simplifySloppy(indices, positions, 3, null, target, 1);
  if (s.length === 0 || s.length > target) throw new WorkerError("decimationFailed", `cannot reduce the model to ${budget} triangles`, { hint: "raise triangleBudget" });
  return { indices: s, error: e, method: "meshoptimizer-sloppy" };
}

/** Area-weighted smooth normals, shared across vertices at the same position (no shading seams at UV seams). */
function smoothNormals(pos: Float32Array, idx: Uint32Array): Float32Array {
  const n = new Float32Array(pos.length);
  const remap = MeshoptSimplifier.generatePositionRemap(pos, 3);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
    const e1x = pos[b * 3]! - pos[a * 3]!, e1y = pos[b * 3 + 1]! - pos[a * 3 + 1]!, e1z = pos[b * 3 + 2]! - pos[a * 3 + 2]!;
    const e2x = pos[c * 3]! - pos[a * 3]!, e2y = pos[c * 3 + 1]! - pos[a * 3 + 1]!, e2z = pos[c * 3 + 2]! - pos[a * 3 + 2]!;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    for (const v of [a, b, c]) {
      const r = remap[v]!;
      n[r * 3] = n[r * 3]! + nx;
      n[r * 3 + 1] = n[r * 3 + 1]! + ny;
      n[r * 3 + 2] = n[r * 3 + 2]! + nz;
    }
  }
  for (let v = 0; v < pos.length / 3; v++) {
    const r = remap[v]!;
    let x = n[r * 3]!, y = n[r * 3 + 1]!, z = n[r * 3 + 2]!;
    const l = Math.hypot(x, y, z);
    if (l > 1e-20) (x /= l), (y /= l), (z /= l);
    else (x = 0), (y = 1), (z = 0);
    // Write after reading the representative (r <= v, so the representative is final before use).
    if (r === v) (n[v * 3] = x), (n[v * 3 + 1] = y), (n[v * 3 + 2] = z);
  }
  for (let v = 0; v < pos.length / 3; v++) {
    const r = remap[v]!;
    if (r !== v) (n[v * 3] = n[r * 3]!), (n[v * 3 + 1] = n[r * 3 + 1]!), (n[v * 3 + 2] = n[r * 3 + 2]!);
  }
  return n;
}

/** Drop degenerate triangles (zero area in float32): normals must be unit length. */
function dropDegenerate(pos: Float32Array, idx: Uint32Array): Uint32Array {
  const keep = new Uint32Array(idx.length);
  let k = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
    if (a === b || b === c || a === c) continue;
    const e1x = pos[b * 3]! - pos[a * 3]!, e1y = pos[b * 3 + 1]! - pos[a * 3 + 1]!, e1z = pos[b * 3 + 2]! - pos[a * 3 + 2]!;
    const e2x = pos[c * 3]! - pos[a * 3]!, e2y = pos[c * 3 + 1]! - pos[a * 3 + 1]!, e2z = pos[c * 3 + 2]! - pos[a * 3 + 2]!;
    const l = Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    if (l > 1e-12) (keep[k++] = a), (keep[k++] = b), (keep[k++] = c);
  }
  return keep.slice(0, k);
}

export async function optimiseGenerated(bytes: Uint8Array, o: GeneratedOptions): Promise<GeneratedResult> {
  await MeshoptSimplifier.ready;
  const cp = o.checkpoint ?? (() => undefined);
  const s = readIndexedScene(bytes, { maxTriangles: 4_000_000 });
  const warnings = [...s.warnings];
  const V = s.positions.length / 3;
  const trianglesBefore = s.indices.length / 3;
  if (trianglesBefore === 0) throw new WorkerError("glbEmpty", "input GLB has no triangles");
  cp();

  // --- orient, scale, pivot (in place) ---
  const pos = s.positions;
  if (o.upAxis === "z") for (let i = 0; i < pos.length; i += 3) {
    const y = pos[i + 1]!, z = pos[i + 2]!;
    pos[i + 1] = z;
    pos[i + 2] = -y;
  }
  const bb = (p: Float32Array) => {
    const mn: V3 = [Infinity, Infinity, Infinity], mx: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
      const v = p[i + k]!;
      if (v < mn[k]!) mn[k] = v;
      if (v > mx[k]!) mx[k] = v;
    }
    return { min: mn, max: mx };
  };
  let b0 = bb(pos);
  let rotatedYawDeg = 0;
  if (o.alignLongestAxis === "z" && b0.max[0] - b0.min[0] > b0.max[2] - b0.min[2]) {
    // Yaw +90 deg about Y: (x, z) -> (-z, x)... keep handedness: x' = -z, z' = x.
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i]!, z = pos[i + 2]!;
      pos[i] = -z;
      pos[i + 2] = x;
    }
    rotatedYawDeg = 90;
    b0 = bb(pos);
  }
  const ext = Math.max(b0.max[0] - b0.min[0], b0.max[1] - b0.min[1], b0.max[2] - b0.min[2]);
  const h0 = b0.max[1] - b0.min[1];
  let scale = 1;
  if (o.targetHeight !== undefined && h0 > 0) scale = o.targetHeight / h0;
  else if (o.targetMaxExtent !== undefined && ext > 0) scale = o.targetMaxExtent / ext;
  const pivot: V3 = [-((b0.min[0] + b0.max[0]) / 2) * scale, -b0.min[1] * scale, -((b0.min[2] + b0.max[2]) / 2) * scale];
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] = pos[i]! * scale + pivot[0];
    pos[i + 1] = pos[i + 1]! * scale + pivot[1];
    pos[i + 2] = pos[i + 2]! * scale + pivot[2];
  }
  cp();

  // --- textures ---
  const texturedMats = [...new Set(s.materials.map((m) => m.image).filter((x): x is number => x !== null))];
  const usedImages = new Set(texturedMats);
  const droppedTextures = s.images.length - usedImages.size;
  if (droppedTextures > 0) warnings.push(`${droppedTextures} texture(s) dropped (normal / roughness-metalness maps are not used by the client)`);
  let mode: "bake" | "keep" = o.textures;
  if (mode === "keep" && texturedMats.length !== 1) {
    if (texturedMats.length > 1) warnings.push("keep-textures needs a single base-colour texture: baked into vertex colours instead");
    mode = "bake";
  }

  let outPos: Float32Array, outIdx: Uint32Array, outCol: Uint8Array | null = null, outUv: Float32Array | null = null;
  let texJpeg: Uint8Array | null = null;
  let texSize: { width: number; height: number } | null = null;
  let verticesWelded = V;
  let simp: ReturnType<typeof simplifyToBudget>;

  if (mode === "bake") {
    // Per-vertex base colour (sRGB 0..255) = factor x texture sample, then welded by position.
    const decoded = new Map<number, DecodedImage>();
    for (const i of texturedMats) {
      try {
        // Bake from a <= 1024 px copy: per-vertex sampling does not need more and saves time.
        decoded.set(i, downscale(decodeImage(s.images[i]!.bytes, o.maxInputTextureSize), Math.max(256, o.maxTextureSize)));
      } catch (e) {
        if (e instanceof WorkerError && e.code === "textureTooLarge") throw e;
        warnings.push(`texture ${i} could not be decoded (${(e as Error).message.slice(0, 80)}); its base colour is used`);
      }
      cp();
    }
    const remap = MeshoptSimplifier.generatePositionRemap(pos, 3);
    const acc = new Float64Array(V * 4);
    const cnt = new Uint32Array(V);
    const tmp = new Float64Array(4);
    for (let v = 0; v < V; v++) {
      const mi = s.vertexMaterial[v]!;
      const m = mi >= 0 ? s.materials[mi] : undefined;
      const f = m?.factor ?? [1, 1, 1, 1];
      const img = m?.image != null ? decoded.get(m.image) : undefined;
      if (img) sampleBilinear(img, s.uvs[v * 2]!, s.uvs[v * 2 + 1]!, tmp);
      else (tmp[0] = 255), (tmp[1] = 255), (tmp[2] = 255), (tmp[3] = 255);
      const r = remap[v]!;
      // Average in linear light; factors are linear per glTF.
      acc[r * 4] = acc[r * 4]! + srgbToLin(tmp[0]! / 255) * f[0]!;
      acc[r * 4 + 1] = acc[r * 4 + 1]! + srgbToLin(tmp[1]! / 255) * f[1]!;
      acc[r * 4 + 2] = acc[r * 4 + 2]! + srgbToLin(tmp[2]! / 255) * f[2]!;
      acc[r * 4 + 3] = acc[r * 4 + 3]! + (tmp[3]! / 255) * f[3]!;
      cnt[r] = cnt[r]! + 1;
    }
    decoded.clear();
    cp();
    // Colour welded by position (vertices split only for UV seams share one colour). The INDICES are
    // not welded: the simplifier detects seams itself and stalls on a position-welded copy.
    const attrs = new Float32Array(V * 3);
    let welded = 0;
    for (let v = 0; v < V; v++) {
      const r = remap[v]!;
      if (r === v) welded++;
      const n = cnt[r]! || 1;
      for (let c = 0; c < 3; c++) attrs[v * 3 + c] = linToSrgb(Math.min(1, acc[r * 4 + c]! / n));
    }
    verticesWelded = welded;
    simp = simplifyToBudget(s.indices, pos, attrs, 3, [0.5, 0.5, 0.5], o.triangleBudget, cp);
    const [cmap, unique] = MeshoptSimplifier.compactMesh(simp.indices);
    // compactMesh remaps simp.indices in place and returns old->new.
    outPos = new Float32Array(unique * 3);
    outCol = new Uint8Array(unique * 4);
    for (let v = 0; v < cmap.length; v++) {
      const nv = cmap[v]!;
      if (nv === 0xffffffff || nv >= unique) continue;
      outPos[nv * 3] = pos[v * 3]!;
      outPos[nv * 3 + 1] = pos[v * 3 + 1]!;
      outPos[nv * 3 + 2] = pos[v * 3 + 2]!;
      for (let c = 0; c < 3; c++) outCol[nv * 4 + c] = Math.round(attrs[v * 3 + c]! * 255);
      outCol[nv * 4 + 3] = 255;
    }
    outIdx = simp.indices;
  } else {
    const ii = texturedMats[0]!;
    const img = downscale(decodeImage(s.images[ii]!.bytes, o.maxInputTextureSize), o.maxTextureSize);
    texJpeg = encodeJpeg(img, 85);
    texSize = { width: img.width, height: img.height };
    cp();
    // UV seams are handled by the simplifier (it treats same-position vertices as one).
    simp = simplifyToBudget(s.indices, pos, s.uvs, 2, [1, 1], o.triangleBudget, cp);
    const [cmap, unique] = MeshoptSimplifier.compactMesh(simp.indices);
    outPos = new Float32Array(unique * 3);
    outUv = new Float32Array(unique * 2);
    for (let v = 0; v < cmap.length; v++) {
      const nv = cmap[v]!;
      if (nv === 0xffffffff || nv >= unique) continue;
      outPos.set(pos.subarray(v * 3, v * 3 + 3), nv * 3);
      outUv.set(s.uvs.subarray(v * 2, v * 2 + 2), nv * 2);
    }
    outIdx = simp.indices;
  }
  cp();
  outIdx = dropDegenerate(outPos, outIdx);
  if (outIdx.length === 0) throw new WorkerError("decimationFailed", "no triangles left after optimisation");
  // Decimation moves the silhouette: re-establish the base-centre pivot on the final mesh.
  const fb = bb(outPos);
  const d: V3 = [-(fb.min[0] + fb.max[0]) / 2, -fb.min[1], -(fb.min[2] + fb.max[2]) / 2];
  for (let i = 0; i < outPos.length; i += 3) {
    outPos[i] = outPos[i]! + d[0];
    outPos[i + 1] = outPos[i + 1]! + d[1];
    outPos[i + 2] = outPos[i + 2]! + d[2];
  }
  pivot[0] += d[0];
  pivot[1] += d[1];
  pivot[2] += d[2];
  const bounds = { min: [fb.min[0] + d[0], 0, fb.min[2] + d[2]] as V3, max: [fb.max[0] + d[0], fb.max[1] + d[1], fb.max[2] + d[2]] as V3 };
  const normals = smoothNormals(outPos, outIdx);

  const mat0 = s.materials.find((m) => m.image !== null) ?? s.materials[0];
  const roughness = Math.min(1, Math.max(0.35, mat0?.roughness ?? 0.8));
  let glb: Uint8Array;
  if (mode === "bake") {
    const md: MeshData = {
      positions: outPos,
      normals,
      colours: outCol!,
      indices: outIdx,
      groups: [{ material: "m0", vertexStart: 0, vertexCount: outPos.length / 3, indexStart: 0, indexCount: outIdx.length }],
      // Metalness dropped: the ORM map that modulated it is gone, and a fully metallic factor alone looks black.
      materials: { m0: { slot: "baseColour", colour: "#FFFFFF", roughness, metalness: 0 } },
      bounds,
    };
    glb = writeGlb({ roots: [{ name: o.name, mesh: md }], ...(o.extras ? { extras: o.extras } : {}), generator: o.generator });
  } else {
    glb = writeTexturedGlb({ name: o.name, positions: outPos, normals, uvs: outUv!, indices: outIdx, bounds, jpeg: texJpeg!, roughness, generator: o.generator, ...(o.extras ? { extras: o.extras } : {}) });
  }
  return {
    glb,
    bounds,
    scale,
    pivot,
    rotatedYawDeg,
    trianglesBefore,
    trianglesAfter: outIdx.length / 3,
    verticesBefore: V,
    verticesWelded,
    verticesAfter: outPos.length / 3,
    simplifyError: simp.error,
    simplifyMethod: simp.method,
    texture: mode === "keep" ? { mode, width: texSize!.width, height: texSize!.height, bytes: texJpeg!.byteLength } : { mode: texturedMats.length ? "bake" : "none", width: null, height: null, bytes: 0 },
    droppedTextures: mode === "keep" ? droppedTextures : s.images.length,
    warnings: warnings.slice(0, 16),
  };
}

// ---------------------------------------------------------------------------------------------
// Textured GLB writer (keep mode): POSITION, NORMAL, TEXCOORD_0, u32/u16 indices, one JPEG.
// ---------------------------------------------------------------------------------------------

function writeTexturedGlb(o: { name: string; positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array; bounds: { min: V3; max: V3 }; jpeg: Uint8Array; roughness: number; generator: string; extras?: Record<string, unknown> }): Uint8Array {
  const parts: Uint8Array[] = [];
  const views: Json[] = [];
  let off = 0;
  const push = (b: Uint8Array, target?: number) => {
    const pad = (4 - (off % 4)) % 4;
    if (pad) parts.push(new Uint8Array(pad)), (off += pad);
    views.push({ buffer: 0, byteOffset: off, byteLength: b.byteLength, ...(target ? { target } : {}) });
    parts.push(b);
    off += b.byteLength;
    return views.length - 1;
  };
  const V = o.positions.length / 3;
  const small = V < 65536;
  const idxBytes = small ? new Uint8Array(Uint16Array.from(o.indices).buffer) : new Uint8Array(o.indices.buffer, o.indices.byteOffset, o.indices.byteLength);
  const vPos = push(new Uint8Array(o.positions.buffer, o.positions.byteOffset, o.positions.byteLength), 34962);
  const vNrm = push(new Uint8Array(o.normals.buffer, o.normals.byteOffset, o.normals.byteLength), 34962);
  const vUv = push(new Uint8Array(o.uvs.buffer, o.uvs.byteOffset, o.uvs.byteLength), 34962);
  const vIdx = push(idxBytes, 34963);
  const vImg = push(o.jpeg);
  const pad = (4 - (off % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad)), (off += pad);
  const bin = new Uint8Array(off);
  let p = 0;
  for (const b of parts) bin.set(b, p), (p += b.byteLength);
  const json = {
    asset: { version: "2.0", generator: o.generator },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: o.name, mesh: 0, ...(o.extras ? { extras: o.extras } : {}) }],
    meshes: [{ name: o.name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0, mode: 4 }] }],
    materials: [{ name: "generated", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: o.roughness } }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    images: [{ bufferView: vImg, mimeType: "image/jpeg" }],
    accessors: [
      { bufferView: vPos, componentType: 5126, count: V, type: "VEC3", min: o.bounds.min, max: o.bounds.max },
      { bufferView: vNrm, componentType: 5126, count: V, type: "VEC3" },
      { bufferView: vUv, componentType: 5126, count: V, type: "VEC2" },
      { bufferView: vIdx, componentType: small ? 5123 : 5125, count: o.indices.length, type: "SCALAR" },
    ],
    bufferViews: views,
    buffers: [{ byteLength: bin.byteLength }],
  };
  // Exact POSITION min/max (the spec requires them; float32 rounding of the computed bounds).
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < o.positions.length; i += 3) for (let k = 0; k < 3; k++) (mn[k] = Math.min(mn[k]!, o.positions[i + k]!)), (mx[k] = Math.max(mx[k]!, o.positions[i + k]!));
  json.accessors[0]!.min = mn as V3;
  json.accessors[0]!.max = mx as V3;
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jsonLen = Math.ceil(enc.length / 4) * 4;
  const total = 12 + 8 + jsonLen + 8 + bin.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20);
  out.fill(0x20, 20 + enc.length, 20 + jsonLen);
  dv.setUint32(20 + jsonLen, bin.byteLength, true);
  dv.setUint32(24 + jsonLen, 0x004e4942, true);
  out.set(bin, 28 + jsonLen);
  return out;
}
