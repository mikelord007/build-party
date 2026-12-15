/**
 * Minimal GLB -> engine MeshData decoder for hardware-instanced prototypes (scenery species, scatter
 * batches). InstanceView needs typed-array meshes, not a PlayCanvas container.
 *
 * Handles what Build Party's own GLB writer emits: tightly packed POSITION / NORMAL (f32), COLOR_0
 * (u8x4 normalised) and u16/u32 indices, one primitive per material group, material colour in
 * `extras.colour` (sRGB) and the colour slot in `extras.slot`.
 * - Scenery species GLBs carry every LOD level as nodes `lod0`, `lod1`, `lod2` and store vertex
 *   colours as sRGB (`extras.buildParty.decor.colourSpace = "srgb"`).
 * - Other GLBs (scatter prototypes): the first scene node with a mesh, vertex colours linear per
 *   glTF (converted to sRGB here, since instanced materials treat vertex colours as sRGB).
 */
import type { Finish, MeshData, MeshPart, Vec3 } from "./sources";

type Json = Record<string, unknown>;

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function parse(bytes: ArrayBuffer): { json: Json; bin: Uint8Array | null } {
  const dv = new DataView(bytes);
  if (bytes.byteLength < 20 || dv.getUint32(0, true) !== GLB_MAGIC) throw new Error("not a GLB");
  let off = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  while (off + 8 <= bytes.byteLength) {
    const len = dv.getUint32(off, true);
    const type = dv.getUint32(off + 4, true);
    const start = off + 8;
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, start, len)).replace(/[\s\u0000]+$/, "")) as Json;
    else if (type === CHUNK_BIN) bin = new Uint8Array(bytes, start, len);
    off = start + len;
  }
  if (!json) throw new Error("GLB without JSON");
  return { json, bin };
}

function accessor(g: { json: Json; bin: Uint8Array | null }, index: number): Float32Array | Uint8Array | Uint16Array | Uint32Array {
  const a = (g.json["accessors"] as Json[] | undefined)?.[index];
  if (!a || !g.bin) throw new Error(`accessor ${index} missing`);
  const view = (g.json["bufferViews"] as Json[])[a["bufferView"] as number]!;
  const count = (a["count"] as number) * (COMPONENTS[a["type"] as string] ?? 1);
  const offset = ((view["byteOffset"] as number | undefined) ?? 0) + ((a["byteOffset"] as number | undefined) ?? 0);
  const copy = g.bin.slice(offset, offset + (view["byteLength"] as number));
  switch (a["componentType"]) {
    case 5126:
      return new Float32Array(copy.buffer, 0, count);
    case 5121:
      return new Uint8Array(copy.buffer, 0, count);
    case 5123:
      return new Uint16Array(copy.buffer, 0, count);
    case 5125:
      return new Uint32Array(copy.buffer, 0, count);
    default:
      throw new Error(`componentType ${String(a["componentType"])}`);
  }
}

const LIN_TO_SRGB = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const l = i / 255;
    const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
    t[i] = Math.round(Math.min(1, Math.max(0, s)) * 255);
  }
  return t;
})();

function meshData(g: { json: Json; bin: Uint8Array | null }, meshIndex: number, srgb: boolean): MeshData {
  const mesh = (g.json["meshes"] as Json[])[meshIndex]!;
  const materials = (g.json["materials"] as Json[] | undefined) ?? [];
  const parts: MeshPart[] = [];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh["primitives"] as Json[]) {
    const attrs = p["attributes"] as Record<string, number>;
    const positions = accessor(g, attrs["POSITION"]!) as Float32Array;
    const normals = attrs["NORMAL"] !== undefined ? (accessor(g, attrs["NORMAL"]) as Float32Array) : undefined;
    let colors = attrs["COLOR_0"] !== undefined ? (accessor(g, attrs["COLOR_0"]) as Uint8Array) : undefined;
    if (colors && !srgb) {
      const c = new Uint8Array(colors.length);
      for (let i = 0; i < colors.length; i++) c[i] = i % 4 === 3 ? colors[i]! : LIN_TO_SRGB[colors[i]!]!;
      colors = c;
    }
    const indices = p["indices"] !== undefined ? (accessor(g, p["indices"] as number) as Uint16Array | Uint32Array) : undefined;
    const mat = materials[(p["material"] as number | undefined) ?? -1] ?? {};
    const extras = (mat["extras"] as Json | undefined) ?? {};
    const pbr = (mat["pbrMetallicRoughness"] as Json | undefined) ?? {};
    const metal = (pbr["metallicFactor"] as number | undefined) ?? 0;
    const rough = (pbr["roughnessFactor"] as number | undefined) ?? 1;
    const emissive = typeof extras["emissiveIntensity"] === "number" || Array.isArray(mat["emissiveFactor"]);
    const finish: Finish = emissive ? "glowing" : metal > 0.5 || rough < 0.4 ? "shiny" : "matte";
    const slot = extras["slot"] === null ? null : typeof extras["slot"] === "string" ? (extras["slot"] as string) : "baseColour";
    const opacity = ((pbr["baseColorFactor"] as number[] | undefined)?.[3] ?? 1) as number;
    const part: MeshPart = {
      name: typeof mat["name"] === "string" ? (mat["name"] as string) : `part${parts.length}`,
      positions,
      ...(normals ? { normals } : {}),
      ...(colors ? { colors } : {}),
      ...(indices ? { indices } : {}),
      slot: slot ?? "baseColour",
      finish,
      ...(typeof extras["colour"] === "string" ? { defaultColour: extras["colour"] as string } : {}),
      colourSpace: "srgb",
    };
    if (slot === null) part.vertexColourOnly = true;
    if (opacity < 1) part.opacity = opacity;
    for (let i = 0; i < positions.length; i += 3) {
      for (let d = 0; d < 3; d++) {
        const v = positions[i + d]!;
        if (v < min[d]!) min[d] = v;
        if (v > max[d]!) max[d] = v;
      }
    }
    parts.push(part);
  }
  return { parts, bounds: { min, max } };
}

export interface DecodedPrototype {
  data: MeshData;
  lods: MeshData[];
}

/** Decode an instancing prototype GLB (all LOD levels when present). */
export function decodePrototypeGlb(bytes: ArrayBuffer): DecodedPrototype {
  const g = parse(bytes);
  const bp = ((g.json["extras"] as Json | undefined)?.["buildParty"] as Json | undefined) ?? {};
  const decor = bp["decor"] as Json | undefined;
  const srgb = decor?.["colourSpace"] === "srgb";
  const nodes = (g.json["nodes"] as Json[] | undefined) ?? [];
  const byName = (n: string) => nodes.find((x) => x["name"] === n && typeof x["mesh"] === "number");
  const lod0 = byName("lod0");
  if (lod0) {
    const lods: MeshData[] = [];
    for (let i = 1; i < 4; i++) {
      const n = byName(`lod${i}`);
      if (n) lods.push(meshData(g, n["mesh"] as number, srgb));
    }
    return { data: meshData(g, lod0["mesh"] as number, srgb), lods };
  }
  // First scene node (depth first) with a mesh.
  const scene = ((g.json["scenes"] as Json[] | undefined)?.[(g.json["scene"] as number | undefined) ?? 0]?.["nodes"] as number[] | undefined) ?? [];
  const stack = [...scene];
  while (stack.length) {
    const n = nodes[stack.shift()!];
    if (!n) continue;
    if (typeof n["mesh"] === "number") return { data: meshData(g, n["mesh"] as number, srgb), lods: [] };
    stack.push(...((n["children"] as number[] | undefined) ?? []));
  }
  throw new Error("GLB has no mesh");
}
