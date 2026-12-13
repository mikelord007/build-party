/**
 * Minimal binary glTF 2.0 writer for `MeshData` (POSITION, NORMAL, COLOR_0 as normalized RGBA8,
 * optional indices). One node + mesh per part, named after the part. Exists so the GLB-bytes path
 * of the renderer is exercised before procgen's real writer lands; procgen replaces it.
 */
import type { MeshData } from "./sources";

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

function pad4(n: number): number {
  return (n + 3) & ~3;
}

export function encodeGlb(mesh: MeshData): ArrayBuffer {
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  const materials: Record<string, unknown>[] = [];
  const chunks: Uint8Array[] = [];
  let byteOffset = 0;

  const addView = (bytes: Uint8Array, target: number): number => {
    const offset = byteOffset;
    const padded = pad4(bytes.byteLength);
    const copy = new Uint8Array(padded);
    copy.set(bytes);
    chunks.push(copy);
    byteOffset += padded;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target });
    return bufferViews.length - 1;
  };

  mesh.parts.forEach((part, index) => {
    const count = part.positions.length / 3;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < part.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = part.positions[i + k] as number;
        if (v < (min[k] as number)) min[k] = v;
        if (v > (max[k] as number)) max[k] = v;
      }
    }
    const attributes: Record<string, number> = {};
    const posView = addView(new Uint8Array(part.positions.buffer, part.positions.byteOffset, part.positions.byteLength), 34962);
    accessors.push({ bufferView: posView, componentType: 5126, count, type: "VEC3", min, max });
    attributes.POSITION = accessors.length - 1;
    if (part.normals) {
      const nView = addView(new Uint8Array(part.normals.buffer, part.normals.byteOffset, part.normals.byteLength), 34962);
      accessors.push({ bufferView: nView, componentType: 5126, count, type: "VEC3" });
      attributes.NORMAL = accessors.length - 1;
    }
    if (part.colors) {
      const cView = addView(new Uint8Array(part.colors.buffer, part.colors.byteOffset, part.colors.byteLength), 34962);
      accessors.push({ bufferView: cView, componentType: 5121, normalized: true, count, type: "VEC4" });
      attributes.COLOR_0 = accessors.length - 1;
    }
    const primitive: Record<string, unknown> = { attributes, mode: 4, material: index };
    if (part.indices) {
      const is32 = part.indices instanceof Uint32Array;
      const iView = addView(new Uint8Array(part.indices.buffer, part.indices.byteOffset, part.indices.byteLength), 34963);
      accessors.push({ bufferView: iView, componentType: is32 ? 5125 : 5123, count: part.indices.length, type: "SCALAR" });
      primitive.indices = accessors.length - 1;
    }
    materials.push({
      name: part.slot,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: part.finish === "shiny" ? 0.35 : 1 },
    });
    meshes.push({ name: part.name, primitives: [primitive] });
    nodes.push({ name: part.name, mesh: meshes.length - 1 });
  });

  const json = {
    asset: { version: "2.0", generator: "Build Party web placeholder writer" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: byteOffset }],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = pad4(jsonBytes.byteLength);
  const total = 12 + 8 + jsonPadded + 8 + byteOffset;
  const out = new ArrayBuffer(total);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonPadded, true);
  dv.setUint32(16, CHUNK_JSON, true);
  u8.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPadded; i++) u8[20 + i] = 0x20;
  const binStart = 20 + jsonPadded;
  dv.setUint32(binStart, byteOffset, true);
  dv.setUint32(binStart + 4, CHUNK_BIN, true);
  let o = binStart + 8;
  for (const c of chunks) {
    u8.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** Parse the JSON chunk of a GLB (tests and diagnostics). */
export function readGlbJson(bytes: ArrayBuffer): { asset: { version: string }; meshes: { name: string }[] } {
  const dv = new DataView(bytes);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error("not a GLB");
  const len = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== CHUNK_JSON) throw new Error("first chunk is not JSON");
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, len)));
}
