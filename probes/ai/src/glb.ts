/**
 * validateGlb(bytes): structural + budget validation of a binary glTF 2.0 container
 * (spec: https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#glb-file-format-specification).
 * Never throws on malformed input: returns { ok:false, errors }.
 */

export interface GlbBudgets {
  maxBytes: number;
  maxTriangles: number;
  maxVertices: number;
  maxTextureDimension: number;
  maxTextures: number;
}

export const DEFAULT_GLB_BUDGETS: GlbBudgets = {
  maxBytes: 32 * 1024 * 1024,
  maxTriangles: 300_000,
  maxVertices: 300_000,
  maxTextureDimension: 4096,
  maxTextures: 16,
};

export interface GlbReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    bytes: number;
    version: number | null;
    triangles: number;
    vertices: number;
    meshes: number;
    materials: number;
    textures: Array<{ index: number; mimeType: string | null; width: number | null; height: number | null }>;
    skins: number;
    joints: number;
    animations: number;
    extensionsUsed: string[];
    extensionsRequired: string[];
    boundingBox: { min: [number, number, number]; max: [number, number, number]; size: [number, number, number] } | null;
    unitsGuess: "meters (plausible)" | "likely centimeters or millimeters (too large)" | "likely too small (sub-centimeter)" | "unknown";
  };
}

const MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"
const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
/** Extensions we can load at runtime; anything else in extensionsRequired is rejected. */
const SUPPORTED_REQUIRED_EXTENSIONS = new Set(["KHR_materials_unlit", "KHR_texture_transform", "KHR_mesh_quantization"]);

type Json = Record<string, unknown>;
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function validateGlb(bytes: Uint8Array, budgets: GlbBudgets = DEFAULT_GLB_BUDGETS): GlbReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const report: GlbReport = {
    ok: false,
    errors,
    warnings,
    stats: {
      bytes: bytes.byteLength,
      version: null,
      triangles: 0,
      vertices: 0,
      meshes: 0,
      materials: 0,
      textures: [],
      skins: 0,
      joints: 0,
      animations: 0,
      extensionsUsed: [],
      extensionsRequired: [],
      boundingBox: null,
      unitsGuess: "unknown",
    },
  };
  const done = () => ((report.ok = errors.length === 0), report);

  if (bytes.byteLength > budgets.maxBytes) errors.push(`file is ${bytes.byteLength} bytes > budget ${budgets.maxBytes}`);
  if (bytes.byteLength < 20) return errors.push("truncated: smaller than GLB header + first chunk header"), done();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) return errors.push("bad magic (not a GLB)"), done();
  const version = dv.getUint32(4, true);
  report.stats.version = version;
  if (version !== 2) return errors.push(`unsupported GLB version ${version}`), done();
  const declared = dv.getUint32(8, true);
  if (declared !== bytes.byteLength) {
    errors.push(`header length ${declared} != actual ${bytes.byteLength} (${declared > bytes.byteLength ? "truncated" : "trailing bytes"})`);
    if (declared > bytes.byteLength) return done();
  }

  // Chunks
  let offset = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  let chunkIndex = 0;
  while (offset < declared) {
    if (offset + 8 > bytes.byteLength) return errors.push(`truncated chunk header at ${offset}`), done();
    const len = dv.getUint32(offset, true);
    const type = dv.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + len > bytes.byteLength) return errors.push(`chunk ${chunkIndex} length ${len} overruns file (truncated)`), done();
    if (len % 4 !== 0) errors.push(`chunk ${chunkIndex} length ${len} not 4-byte aligned`);
    if (chunkIndex === 0 && type !== CHUNK_JSON) return errors.push("first chunk is not JSON"), done();
    if (type === CHUNK_JSON) {
      if (json) return errors.push("more than one JSON chunk"), done();
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, start + len)).replace(/[\s\u0000]+$/, "")) as Json;
      } catch (e) {
        return errors.push(`JSON chunk does not parse: ${(e as Error).message}`), done();
      }
    } else if (type === CHUNK_BIN) {
      if (chunkIndex !== 1) errors.push("BIN chunk must be the second chunk");
      if (bin) return errors.push("more than one BIN chunk"), done();
      bin = bytes.subarray(start, start + len);
    } else {
      warnings.push(`unknown chunk type 0x${type.toString(16)} ignored`);
    }
    offset = start + len;
    chunkIndex++;
  }
  if (!json) return errors.push("missing JSON chunk"), done();

  const asset = json["asset"] as Json | undefined;
  if (!asset || typeof asset["version"] !== "string" || !asset["version"].startsWith("2.")) errors.push("asset.version must be '2.x'");
  report.stats.extensionsUsed = Array.isArray(json["extensionsUsed"]) ? (json["extensionsUsed"] as string[]) : [];
  report.stats.extensionsRequired = Array.isArray(json["extensionsRequired"]) ? (json["extensionsRequired"] as string[]) : [];
  for (const ext of report.stats.extensionsRequired) {
    if (!SUPPORTED_REQUIRED_EXTENSIONS.has(ext)) errors.push(`extensionsRequired contains unsupported '${ext}'`);
  }

  // Buffers: only the GLB BIN chunk (no uri) or embedded data: URIs are allowed.
  const buffers = arr(json["buffers"]);
  const bufferLengths: number[] = [];
  buffers.forEach((b, i) => {
    const byteLength = num(b["byteLength"]) ?? -1;
    if (byteLength < 0) errors.push(`buffers[${i}].byteLength missing`);
    const uri = b["uri"];
    if (uri === undefined) {
      if (i !== 0) errors.push(`buffers[${i}] has no uri but only buffers[0] may reference the BIN chunk`);
      else if (!bin) errors.push("buffers[0] references the BIN chunk but there is none");
      else if (byteLength > bin.byteLength) errors.push(`buffers[0].byteLength ${byteLength} > BIN chunk ${bin.byteLength}`);
      bufferLengths.push(bin ? Math.min(byteLength, bin.byteLength) : 0);
    } else if (typeof uri === "string" && uri.startsWith("data:")) {
      warnings.push(`buffers[${i}] uses an embedded data: URI (inefficient)`);
      bufferLengths.push(byteLength);
    } else {
      errors.push(`buffers[${i}].uri is an external reference (${String(uri).slice(0, 80)})`);
      bufferLengths.push(0);
    }
  });

  // BufferViews
  const views = arr(json["bufferViews"]);
  views.forEach((v, i) => {
    const b = num(v["buffer"]);
    const off = num(v["byteOffset"]) ?? 0;
    const len = num(v["byteLength"]);
    if (b === undefined || b < 0 || b >= buffers.length) return errors.push(`bufferViews[${i}].buffer out of range`);
    if (len === undefined || len < 0) return errors.push(`bufferViews[${i}].byteLength invalid`);
    if (off + len > (bufferLengths[b] ?? 0)) errors.push(`bufferViews[${i}] [${off}, ${off + len}) exceeds buffer ${b} length ${bufferLengths[b]}`);
    const stride = num(v["byteStride"]);
    if (stride !== undefined && (stride < 4 || stride > 252 || stride % 4 !== 0)) errors.push(`bufferViews[${i}].byteStride ${stride} invalid`);
  });

  // Accessors
  const accessors = arr(json["accessors"]);
  accessors.forEach((a, i) => {
    const count = num(a["count"]);
    const comp = COMPONENT_SIZE[num(a["componentType"]) ?? -1];
    const tc = TYPE_COUNT[String(a["type"])];
    if (count === undefined || count < 1) return errors.push(`accessors[${i}].count invalid`);
    if (!comp || !tc) return errors.push(`accessors[${i}] has invalid componentType/type`);
    const bv = num(a["bufferView"]);
    if (bv === undefined) return; // all zeros (or sparse only)
    const view = views[bv];
    if (!view) return errors.push(`accessors[${i}].bufferView ${bv} out of range`);
    const elem = comp * tc;
    const stride = num(view["byteStride"]) ?? elem;
    const end = (num(a["byteOffset"]) ?? 0) + stride * (count - 1) + elem;
    const viewLen = num(view["byteLength"]) ?? 0;
    if (end > viewLen) errors.push(`accessors[${i}] needs ${end} bytes but bufferView ${bv} has ${viewLen} (out of bounds)`);
  });

  // Meshes: triangles, vertices, local bounds per mesh
  const meshes = arr(json["meshes"]);
  report.stats.meshes = meshes.length;
  report.stats.materials = arr(json["materials"]).length;
  const meshBounds: Array<{ min: number[]; max: number[] } | null> = [];
  meshes.forEach((m, mi) => {
    let mb: { min: number[]; max: number[] } | null = null;
    arr(m["primitives"]).forEach((p, pi) => {
      const attrs = (p["attributes"] ?? {}) as Json;
      const posIdx = num(attrs["POSITION"]);
      const pos = posIdx !== undefined ? accessors[posIdx] : undefined;
      if (!pos) return errors.push(`meshes[${mi}].primitives[${pi}] has no valid POSITION accessor`);
      const vcount = num(pos["count"]) ?? 0;
      report.stats.vertices += vcount;
      const idx = num(p["indices"]);
      const n = idx !== undefined ? (num(accessors[idx]?.["count"]) ?? 0) : vcount;
      const mode = num(p["mode"]) ?? 4;
      if (mode === 4) report.stats.triangles += Math.floor(n / 3);
      else if (mode === 5 || mode === 6) report.stats.triangles += Math.max(0, n - 2);
      const min = pos["min"];
      const max = pos["max"];
      if (Array.isArray(min) && Array.isArray(max) && min.length === 3 && max.length === 3) {
        mb = mb ? { min: mb.min.map((v, k) => Math.min(v, min[k] as number)), max: mb.max.map((v, k) => Math.max(v, max[k] as number)) } : { min: min as number[], max: max as number[] };
      } else warnings.push(`meshes[${mi}].primitives[${pi}] POSITION lacks min/max (required by spec)`);
    });
    meshBounds.push(mb);
  });

  // World-space bounds: walk the default scene's node tree applying TRS / matrix.
  const nodes = arr(json["nodes"]);
  const scenes = arr(json["scenes"]);
  const sceneIdx = num(json["scene"]) ?? 0;
  const sceneNodes = scenes[sceneIdx]?.["nodes"];
  const childSet = new Set(nodes.flatMap((n) => (Array.isArray(n["children"]) ? (n["children"] as number[]) : [])));
  const roots: unknown[] = Array.isArray(sceneNodes) ? sceneNodes : nodes.map((_, i) => i).filter((i) => !childSet.has(i));
  const gmin = [Infinity, Infinity, Infinity];
  const gmax = [-Infinity, -Infinity, -Infinity];
  const visited = new Set<number>();
  const walk = (ni: number, parent: number[]): void => {
    if (visited.has(ni)) return errors.push(`node cycle at nodes[${ni}]`), undefined;
    visited.add(ni);
    const node = nodes[ni];
    if (!node) return errors.push(`node index ${ni} out of range`), undefined;
    const world = mul(parent, localMatrix(node));
    const mi = num(node["mesh"]);
    const b = mi !== undefined ? meshBounds[mi] : null;
    if (b) {
      for (const cx of [b.min[0]!, b.max[0]!]) for (const cy of [b.min[1]!, b.max[1]!]) for (const cz of [b.min[2]!, b.max[2]!]) {
        const p = apply(world, [cx, cy, cz]);
        for (let k = 0; k < 3; k++) (gmin[k] = Math.min(gmin[k]!, p[k]!)), (gmax[k] = Math.max(gmax[k]!, p[k]!));
      }
    }
    for (const c of Array.isArray(node["children"]) ? (node["children"] as number[]) : []) walk(c, world);
  };
  for (const r of roots) if (typeof r === "number") walk(r, IDENTITY);
  if (Number.isFinite(gmin[0]!)) {
    const size = [gmax[0]! - gmin[0]!, gmax[1]! - gmin[1]!, gmax[2]! - gmin[2]!] as [number, number, number];
    report.stats.boundingBox = { min: gmin as [number, number, number], max: gmax as [number, number, number], size };
    const extent = Math.max(...size);
    report.stats.unitsGuess = extent > 1000 ? "likely centimeters or millimeters (too large)" : extent < 0.01 ? "likely too small (sub-centimeter)" : "meters (plausible)";
  }

  // Images / textures: embedded only; read PNG/JPEG dimensions from bufferViews.
  const images = arr(json["images"]);
  images.forEach((img, i) => {
    const uri = img["uri"];
    let width: number | null = null;
    let height: number | null = null;
    const mime = typeof img["mimeType"] === "string" ? (img["mimeType"] as string) : null;
    if (typeof uri === "string" && !uri.startsWith("data:")) errors.push(`images[${i}].uri is an external reference (${uri.slice(0, 80)})`);
    const bv = num(img["bufferView"]);
    if (bv !== undefined && bin && views[bv] && num(views[bv]!["buffer"]) === 0) {
      const off = num(views[bv]!["byteOffset"]) ?? 0;
      const len = num(views[bv]!["byteLength"]) ?? 0;
      if (off + len <= bin.byteLength) ({ width, height } = imageSize(bin.subarray(off, off + len)));
    }
    if (width !== null && height !== null && Math.max(width, height) > budgets.maxTextureDimension) {
      errors.push(`images[${i}] is ${width}x${height} > budget ${budgets.maxTextureDimension}`);
    }
    report.stats.textures.push({ index: i, mimeType: mime, width, height });
  });
  if (images.length > budgets.maxTextures) errors.push(`${images.length} images > budget ${budgets.maxTextures}`);

  const skins = arr(json["skins"]);
  report.stats.skins = skins.length;
  report.stats.joints = skins.reduce((n, s) => n + (Array.isArray(s["joints"]) ? (s["joints"] as unknown[]).length : 0), 0);
  report.stats.animations = arr(json["animations"]).length;

  if (report.stats.triangles > budgets.maxTriangles) errors.push(`${report.stats.triangles} triangles > budget ${budgets.maxTriangles}`);
  if (report.stats.vertices > budgets.maxVertices) errors.push(`${report.stats.vertices} vertices > budget ${budgets.maxVertices}`);
  return done();
}

function imageSize(b: Uint8Array): { width: number | null; height: number | null } {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // PNG: 8-byte signature, IHDR width/height at 16/20 (big-endian)
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  // JPEG: scan for SOFn marker
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return { width: null, height: null };
      const marker = b[i + 1]!;
      const len = dv.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) };
      }
      i += 2 + len;
    }
  }
  return { width: null, height: null };
}

// Column-major 4x4 matrices, as glTF stores them.
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}
function apply(m: number[], p: number[]): number[] {
  return [0, 1, 2].map((r) => m[r]! * p[0]! + m[4 + r]! * p[1]! + m[8 + r]! * p[2]! + m[12 + r]!);
}
function localMatrix(node: Json): number[] {
  if (Array.isArray(node["matrix"]) && node["matrix"].length === 16) return node["matrix"] as number[];
  const [tx, ty, tz] = (Array.isArray(node["translation"]) ? node["translation"] : [0, 0, 0]) as number[];
  const [qx, qy, qz, qw] = (Array.isArray(node["rotation"]) ? node["rotation"] : [0, 0, 0, 1]) as number[];
  const [sx, sy, sz] = (Array.isArray(node["scale"]) ? node["scale"] : [1, 1, 1]) as number[];
  const x = qx!, y = qy!, z = qz!, w = qw!;
  return [
    (1 - 2 * (y * y + z * z)) * sx!, 2 * (x * y + z * w) * sx!, 2 * (x * z - y * w) * sx!, 0,
    2 * (x * y - z * w) * sy!, (1 - 2 * (x * x + z * z)) * sy!, 2 * (y * z + x * w) * sy!, 0,
    2 * (x * z + y * w) * sz!, 2 * (y * z - x * w) * sz!, (1 - 2 * (x * x + y * y)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ];
}

/** Test/helper: assemble a GLB from a JSON object and an optional BIN payload (both padded per spec). */
export function buildGlb(json: unknown, bin?: Uint8Array): Uint8Array {
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jsonLen = Math.ceil(enc.length / 4) * 4;
  const binLen = bin ? Math.ceil(bin.length / 4) * 4 : 0;
  const total = 12 + 8 + jsonLen + (bin ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(enc, 20);
  out.fill(0x20, 20 + enc.length, 20 + jsonLen);
  if (bin) {
    const o = 20 + jsonLen;
    dv.setUint32(o, binLen, true);
    dv.setUint32(o + 4, CHUNK_BIN, true);
    out.set(bin, o + 8);
  }
  return out;
}
