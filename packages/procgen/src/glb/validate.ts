/**
 * Strict GLB self-check. Implements the same container rules as the AI probe's `validateGlb`
 * (probes/ai/src/glb.ts: header, chunk order/alignment, embedded buffers only, bufferView and
 * accessor bounds, unsupported required extensions, texture limits, triangle/vertex budgets) plus
 * stricter checks for what we generate: 4-byte aligned views, exact POSITION min/max, index ranges,
 * finite floats, unit normals, normalised u8 COLOR_0, animation sampler sanity and node cycles.
 * Budgets come from the protocol's `Limits`. Never throws: returns `{ ok, errors, warnings, stats }`.
 */
import { DEFAULT_LIMITS, type Limits } from "@buildparty/protocol";
import { CHUNK_BIN, CHUNK_JSON, GLB_MAGIC } from "./writer.js";
import { utf8Decode } from "../util/utf8.js";

export interface GlbBudgets {
  maxBytes: number;
  maxTriangles: number;
  maxVertices: number;
  maxTextureDimension: number;
  maxTextures: number;
}

/** Budgets derived from protocol limits (one asset = one GLB). */
export function glbBudgetsFromLimits(limits: Limits = DEFAULT_LIMITS): GlbBudgets {
  return {
    maxBytes: 8 * 1024 * 1024,
    maxTriangles: limits.maxTrianglesPerAsset,
    maxVertices: limits.maxTrianglesPerAsset * 3,
    maxTextureDimension: limits.maxTextureSize,
    maxTextures: 16,
  };
}

export interface GlbCheckReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    bytes: number;
    triangles: number;
    vertices: number;
    meshes: number;
    materials: number;
    nodes: number;
    animations: number;
    bounds: { min: number[]; max: number[] } | null;
  };
}

const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const SUPPORTED_REQUIRED_EXTENSIONS = new Set(["KHR_materials_unlit", "KHR_texture_transform", "KHR_mesh_quantization"]);

type Json = Record<string, unknown>;
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function checkGlb(bytes: Uint8Array, budgets: GlbBudgets = glbBudgetsFromLimits()): GlbCheckReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const report: GlbCheckReport = {
    ok: false,
    errors,
    warnings,
    stats: { bytes: bytes.byteLength, triangles: 0, vertices: 0, meshes: 0, materials: 0, nodes: 0, animations: 0, bounds: null },
  };
  const done = () => ((report.ok = errors.length === 0), report);
  if (bytes.byteLength > budgets.maxBytes) errors.push(`file is ${bytes.byteLength} bytes > budget ${budgets.maxBytes}`);
  if (bytes.byteLength < 20) return errors.push("truncated"), done();
  if (bytes.byteLength % 4 !== 0) errors.push("file length not 4-byte aligned");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) return errors.push("bad magic"), done();
  if (dv.getUint32(4, true) !== 2) return errors.push("unsupported GLB version"), done();
  const declared = dv.getUint32(8, true);
  if (declared !== bytes.byteLength) return errors.push(`header length ${declared} != actual ${bytes.byteLength}`), done();

  let offset = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  let chunk = 0;
  while (offset < declared) {
    if (offset + 8 > declared) return errors.push("truncated chunk header"), done();
    const len = dv.getUint32(offset, true);
    const type = dv.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + len > declared) return errors.push(`chunk ${chunk} overruns file`), done();
    if (len % 4 !== 0) errors.push(`chunk ${chunk} length not 4-byte aligned`);
    if (chunk === 0 && type !== CHUNK_JSON) return errors.push("first chunk is not JSON"), done();
    if (type === CHUNK_JSON) {
      if (json) return errors.push("more than one JSON chunk"), done();
      try {
        json = JSON.parse(utf8Decode(bytes.subarray(start, start + len), true).replace(/[\s\u0000]+$/, "")) as Json;
      } catch (e) {
        return errors.push(`JSON chunk does not parse: ${(e as Error).message}`), done();
      }
    } else if (type === CHUNK_BIN) {
      if (chunk !== 1) errors.push("BIN chunk must be the second chunk");
      if (bin) return errors.push("more than one BIN chunk"), done();
      bin = bytes.subarray(start, start + len);
    } else warnings.push(`unknown chunk type 0x${type.toString(16)}`);
    offset = start + len;
    chunk++;
  }
  if (!json) return errors.push("missing JSON chunk"), done();
  const asset = json["asset"] as Json | undefined;
  if (!asset || typeof asset["version"] !== "string" || !(asset["version"] as string).startsWith("2.")) errors.push("asset.version must be '2.x'");
  for (const ext of arr(json["extensionsRequired"]) as unknown as string[]) {
    if (!SUPPORTED_REQUIRED_EXTENSIONS.has(ext)) errors.push(`extensionsRequired contains unsupported '${ext}'`);
  }

  // Buffers: GLB BIN chunk only (we never write data: URIs; external URIs are errors).
  const buffers = arr(json["buffers"]);
  if (buffers.length > 1) errors.push("more than one buffer");
  const bufferLen: number[] = [];
  buffers.forEach((b, i) => {
    const bl = num(b["byteLength"]) ?? -1;
    if (b["uri"] !== undefined) {
      const uri = String(b["uri"]);
      if (uri.startsWith("data:")) warnings.push(`buffers[${i}] uses a data: URI`);
      else errors.push(`buffers[${i}].uri is an external reference`);
    } else if (!bin) errors.push(`buffers[${i}] references a missing BIN chunk`);
    else if (bl > bin.byteLength || bl < 0) errors.push(`buffers[${i}].byteLength ${bl} invalid for BIN chunk ${bin.byteLength}`);
    bufferLen.push(bl);
  });

  const views = arr(json["bufferViews"]);
  views.forEach((v, i) => {
    const b = num(v["buffer"]);
    const off = num(v["byteOffset"]) ?? 0;
    const len = num(v["byteLength"]);
    if (b === undefined || b < 0 || b >= buffers.length) return void errors.push(`bufferViews[${i}].buffer out of range`);
    if (len === undefined || len <= 0) return void errors.push(`bufferViews[${i}].byteLength invalid`);
    if (off % 4 !== 0) errors.push(`bufferViews[${i}].byteOffset ${off} not 4-byte aligned`);
    if (off + len > (bufferLen[b] ?? 0)) errors.push(`bufferViews[${i}] exceeds buffer`);
    const stride = num(v["byteStride"]);
    if (stride !== undefined && (stride < 4 || stride > 252 || stride % 4 !== 0)) errors.push(`bufferViews[${i}].byteStride invalid`);
  });

  const accessors = arr(json["accessors"]);
  const view = (a: Json): { dv: DataView; count: number; comps: number; comp: number } | null => {
    const bvI = num(a["bufferView"]);
    const bv = bvI !== undefined ? views[bvI] : undefined;
    if (!bv || !bin) return null;
    const comp = COMPONENT_SIZE[num(a["componentType"]) ?? -1] ?? 0;
    const comps = TYPE_COUNT[String(a["type"])] ?? 0;
    const off = (num(bv["byteOffset"]) ?? 0) + (num(a["byteOffset"]) ?? 0);
    const count = num(a["count"]) ?? 0;
    if (off + count * comp * comps > bin.byteLength) return null;
    return { dv: new DataView(bin.buffer, bin.byteOffset + off, count * comp * comps), count, comps, comp };
  };
  accessors.forEach((a, i) => {
    const count = num(a["count"]);
    const comp = COMPONENT_SIZE[num(a["componentType"]) ?? -1];
    const tc = TYPE_COUNT[String(a["type"])];
    if (count === undefined || count < 1) return void errors.push(`accessors[${i}].count invalid`);
    if (!comp || !tc) return void errors.push(`accessors[${i}] invalid componentType/type`);
    const bvI = num(a["bufferView"]);
    if (bvI === undefined) return;
    const bv = views[bvI];
    if (!bv) return void errors.push(`accessors[${i}].bufferView out of range`);
    const aoff = num(a["byteOffset"]) ?? 0;
    if (aoff % comp !== 0) errors.push(`accessors[${i}].byteOffset not aligned to component size`);
    const stride = num(bv["byteStride"]) ?? comp * tc;
    if (aoff + stride * (count - 1) + comp * tc > (num(bv["byteLength"]) ?? 0)) errors.push(`accessors[${i}] out of bounds of its bufferView`);
    if (num(a["componentType"]) === 5126) {
      const d = view(a);
      if (d) {
        for (let k = 0; k < d.count * d.comps; k++) {
          if (!Number.isFinite(d.dv.getFloat32(k * 4, true))) {
            errors.push(`accessors[${i}] contains a non-finite float`);
            break;
          }
        }
      }
    }
  });

  const meshes = arr(json["meshes"]);
  report.stats.meshes = meshes.length;
  const materials = arr(json["materials"]);
  report.stats.materials = materials.length;
  materials.forEach((m, i) => {
    if (m["pbrMetallicRoughness"] && typeof m["pbrMetallicRoughness"] === "object") {
      const p = m["pbrMetallicRoughness"] as Json;
      if (p["baseColorTexture"] !== undefined) warnings.push(`materials[${i}] uses a texture`);
      const f = p["baseColorFactor"];
      if (Array.isArray(f) && f.some((v) => typeof v !== "number" || v < 0 || v > 1)) errors.push(`materials[${i}].baseColorFactor out of [0,1]`);
    }
  });
  const meshBounds: ({ min: number[]; max: number[] } | null)[] = [];
  meshes.forEach((m, mi) => {
    let mb: { min: number[]; max: number[] } | null = null;
    const prims = arr(m["primitives"]);
    if (prims.length === 0) errors.push(`meshes[${mi}] has no primitives`);
    prims.forEach((p, pi) => {
      const at = (p["attributes"] ?? {}) as Json;
      const pos = accessors[num(at["POSITION"]) ?? -1];
      if (!pos) return void errors.push(`meshes[${mi}].primitives[${pi}] has no POSITION`);
      const vc = num(pos["count"]) ?? 0;
      report.stats.vertices += vc;
      for (const key of Object.keys(at)) {
        const acc = accessors[num(at[key]) ?? -1];
        if (!acc) errors.push(`meshes[${mi}].primitives[${pi}].${key} accessor missing`);
        else if (num(acc["count"]) !== vc) errors.push(`meshes[${mi}].primitives[${pi}].${key} count differs from POSITION`);
      }
      if (pos["type"] !== "VEC3" || num(pos["componentType"]) !== 5126) errors.push(`meshes[${mi}].primitives[${pi}] POSITION must be float VEC3`);
      const min = pos["min"], max = pos["max"];
      if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3) errors.push(`meshes[${mi}].primitives[${pi}] POSITION lacks min/max`);
      else {
        const d = view(pos);
        if (d) {
          const amin = [Infinity, Infinity, Infinity];
          const amax = [-Infinity, -Infinity, -Infinity];
          for (let v = 0; v < d.count; v++) {
            for (let k = 0; k < 3; k++) {
              const x = d.dv.getFloat32((v * 3 + k) * 4, true);
              amin[k] = Math.min(amin[k]!, x);
              amax[k] = Math.max(amax[k]!, x);
            }
          }
          for (let k = 0; k < 3; k++) {
            if (Math.fround(min[k] as number) !== amin[k] || Math.fround(max[k] as number) !== amax[k]) {
              errors.push(`meshes[${mi}].primitives[${pi}] POSITION min/max do not match data`);
              break;
            }
          }
        }
        mb = mb ? { min: mb.min.map((v, k) => Math.min(v, min[k] as number)), max: mb.max.map((v, k) => Math.max(v, max[k] as number)) } : { min: [...(min as number[])], max: [...(max as number[])] };
      }
      const nrm = accessors[num(at["NORMAL"]) ?? -1];
      if (nrm) {
        const d = view(nrm);
        if (d) {
          for (let v = 0; v < d.count; v++) {
            const x = d.dv.getFloat32(v * 12, true), y = d.dv.getFloat32(v * 12 + 4, true), z = d.dv.getFloat32(v * 12 + 8, true);
            if (Math.abs(Math.sqrt(x * x + y * y + z * z) - 1) > 1e-3) {
              errors.push(`meshes[${mi}].primitives[${pi}] NORMAL ${v} is not unit length`);
              break;
            }
          }
        }
      }
      const col = accessors[num(at["COLOR_0"]) ?? -1];
      if (col) {
        const ct = num(col["componentType"]);
        if (!(col["type"] === "VEC3" || col["type"] === "VEC4")) errors.push(`meshes[${mi}].primitives[${pi}] COLOR_0 must be VEC3/VEC4`);
        if (ct !== 5126 && col["normalized"] !== true) errors.push(`meshes[${mi}].primitives[${pi}] integer COLOR_0 must be normalized`);
      }
      const idxI = num(p["indices"]);
      const mode = num(p["mode"]) ?? 4;
      if (mode !== 4) warnings.push(`meshes[${mi}].primitives[${pi}] is not TRIANGLES`);
      if (idxI !== undefined) {
        const ia = accessors[idxI];
        if (!ia) return void errors.push(`meshes[${mi}].primitives[${pi}].indices missing`);
        const n = num(ia["count"]) ?? 0;
        if (n % 3 !== 0) errors.push(`meshes[${mi}].primitives[${pi}] index count not a multiple of 3`);
        report.stats.triangles += Math.floor(n / 3);
        const ct = num(ia["componentType"]);
        if (ct !== 5121 && ct !== 5123 && ct !== 5125) errors.push(`meshes[${mi}].primitives[${pi}] bad index component type`);
        const ivI = num(ia["bufferView"]);
        if (ivI !== undefined && views[ivI]?.["byteStride"] !== undefined) errors.push("index bufferView must not have byteStride");
        const d = view(ia);
        if (d) {
          for (let k = 0; k < n; k++) {
            const v = ct === 5125 ? d.dv.getUint32(k * 4, true) : ct === 5123 ? d.dv.getUint16(k * 2, true) : d.dv.getUint8(k);
            if (v >= vc) {
              errors.push(`meshes[${mi}].primitives[${pi}] index ${k} = ${v} >= vertex count ${vc}`);
              break;
            }
          }
        }
      } else report.stats.triangles += Math.floor(vc / 3);
      const matI = num(p["material"]);
      if (matI !== undefined && !materials[matI]) errors.push(`meshes[${mi}].primitives[${pi}].material out of range`);
    });
    meshBounds.push(mb);
  });

  // Node hierarchy: indices, cycles, single parent, world bounds.
  const nodes = arr(json["nodes"]);
  report.stats.nodes = nodes.length;
  const parentCount = new Array<number>(nodes.length).fill(0);
  nodes.forEach((n, i) => {
    const mi = num(n["mesh"]);
    if (mi !== undefined && !meshes[mi]) errors.push(`nodes[${i}].mesh out of range`);
    for (const c of arr(n["children"]) as unknown as number[]) {
      if (typeof c !== "number" || c < 0 || c >= nodes.length) errors.push(`nodes[${i}] has an invalid child`);
      else parentCount[c]!++;
    }
    const r = n["rotation"];
    if (Array.isArray(r) && Math.abs(Math.sqrt(r.reduce((s: number, v: number) => s + v * v, 0)) - 1) > 1e-3) errors.push(`nodes[${i}].rotation is not a unit quaternion`);
  });
  parentCount.forEach((c, i) => c > 1 && errors.push(`nodes[${i}] has ${c} parents`));
  const scenes = arr(json["scenes"]);
  const roots = (scenes[num(json["scene"]) ?? 0]?.["nodes"] as number[] | undefined) ?? [];
  const gmin = [Infinity, Infinity, Infinity];
  const gmax = [-Infinity, -Infinity, -Infinity];
  const visiting = new Set<number>();
  const walk = (ni: number, parent: number[], depth: number): void => {
    if (visiting.has(ni)) return void errors.push(`node cycle at nodes[${ni}]`);
    if (depth > 64) return void errors.push("node hierarchy too deep");
    const node = nodes[ni];
    if (!node) return void errors.push(`node ${ni} out of range`);
    visiting.add(ni);
    const world = mul(parent, localMatrix(node));
    const mb = meshBounds[num(node["mesh"]) ?? -1];
    if (mb) {
      for (const x of [mb.min[0]!, mb.max[0]!]) for (const y of [mb.min[1]!, mb.max[1]!]) for (const z of [mb.min[2]!, mb.max[2]!]) {
        const p = applyM(world, [x, y, z]);
        for (let k = 0; k < 3; k++) (gmin[k] = Math.min(gmin[k]!, p[k]!)), (gmax[k] = Math.max(gmax[k]!, p[k]!));
      }
    }
    for (const c of arr(node["children"]) as unknown as number[]) walk(c, world, depth + 1);
    visiting.delete(ni);
  };
  for (const r of roots) walk(r, IDENTITY, 0);
  if (Number.isFinite(gmin[0]!)) report.stats.bounds = { min: gmin, max: gmax };

  // Animations
  const anims = arr(json["animations"]);
  report.stats.animations = anims.length;
  anims.forEach((a, ai) => {
    const samplers = arr(a["samplers"]);
    for (const [si, s] of samplers.entries()) {
      const input = accessors[num(s["input"]) ?? -1];
      const output = accessors[num(s["output"]) ?? -1];
      if (!input || !output) {
        errors.push(`animations[${ai}].samplers[${si}] accessor missing`);
        continue;
      }
      if (!Array.isArray(input["min"]) || !Array.isArray(input["max"])) errors.push(`animations[${ai}].samplers[${si}] input lacks min/max`);
      if (num(input["count"]) !== num(output["count"])) errors.push(`animations[${ai}].samplers[${si}] input/output count mismatch`);
      const d = view(input);
      if (d) {
        let prev = -Infinity;
        for (let k = 0; k < d.count; k++) {
          const t = d.dv.getFloat32(k * 4, true);
          if (!(t > prev) || t < 0) {
            errors.push(`animations[${ai}].samplers[${si}] times must be increasing and >= 0`);
            break;
          }
          prev = t;
        }
      }
    }
    for (const c of arr(a["channels"])) {
      if (!samplers[num(c["sampler"]) ?? -1]) errors.push(`animations[${ai}] channel sampler out of range`);
      const t = c["target"] as Json | undefined;
      if (!t || !nodes[num(t["node"]) ?? -1]) errors.push(`animations[${ai}] channel target node out of range`);
    }
  });

  const images = arr(json["images"]);
  images.forEach((img, i) => {
    if (typeof img["uri"] === "string" && !(img["uri"] as string).startsWith("data:")) errors.push(`images[${i}].uri is an external reference`);
  });
  if (images.length > budgets.maxTextures) errors.push(`${images.length} images > budget ${budgets.maxTextures}`);
  if (report.stats.triangles > budgets.maxTriangles) errors.push(`${report.stats.triangles} triangles > budget ${budgets.maxTriangles}`);
  if (report.stats.vertices > budgets.maxVertices) errors.push(`${report.stats.vertices} vertices > budget ${budgets.maxVertices}`);
  return done();
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}
function applyM(m: number[], p: number[]): number[] {
  return [0, 1, 2].map((r) => m[r]! * p[0]! + m[4 + r]! * p[1]! + m[8 + r]! * p[2]! + m[12 + r]!);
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
