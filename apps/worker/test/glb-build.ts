/** Test helper: an indexed, textured GLB (POSITION, TEXCOORD_0, u32 indices, one embedded image), like generated models. */
export function buildGlb(m: { positions: Float32Array; uvs: Float32Array; indices: Uint32Array; image: Uint8Array; imageMime: "image/png" | "image/jpeg" }): Uint8Array {
  const parts = [m.indices, m.positions, m.uvs, m.image].map((a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  const views: Array<{ buffer: 0; byteOffset: number; byteLength: number }> = [];
  let off = 0;
  for (const p of parts) {
    views.push({ buffer: 0, byteOffset: off, byteLength: p.byteLength });
    off += Math.ceil(p.byteLength / 4) * 4;
  }
  const bin = new Uint8Array(off);
  parts.forEach((p, i) => bin.set(p, views[i]!.byteOffset));
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.positions.length; i += 3) for (let k = 0; k < 3; k++) (min[k] = Math.min(min[k]!, m.positions[i + k]!)), (max[k] = Math.max(max[k]!, m.positions[i + k]!));
  const json = {
    asset: { version: "2.0", generator: "test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 1, TEXCOORD_0: 2 }, indices: 0, material: 0, mode: 4 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], baseColorTexture: { index: 0 }, metallicFactor: 1, roughnessFactor: 1 } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 3, mimeType: m.imageMime }],
    accessors: [
      { bufferView: 0, componentType: 5125, count: m.indices.length, type: "SCALAR" },
      { bufferView: 1, componentType: 5126, count: m.positions.length / 3, type: "VEC3", min, max },
      { bufferView: 2, componentType: 5126, count: m.uvs.length / 2, type: "VEC2" },
    ],
    bufferViews: views,
    buffers: [{ byteLength: bin.byteLength }],
  };
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jl = Math.ceil(enc.length / 4) * 4;
  const out = new Uint8Array(12 + 8 + jl + 8 + bin.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.byteLength, true);
  dv.setUint32(12, jl, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20);
  out.fill(0x20, 20 + enc.length, 20 + jl);
  dv.setUint32(20 + jl, bin.byteLength, true);
  dv.setUint32(24 + jl, 0x004e4942, true);
  out.set(bin, 28 + jl);
  return out;
}
