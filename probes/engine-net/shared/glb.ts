// Minimal hand-assembled binary glTF 2.0 writer (no Blender, no deps).
// Layout: 12-byte header | JSON chunk (padded with 0x20) | BIN chunk (padded with 0x00).
import { bounds, type FlatMesh } from './lowpoly';

export interface GlbNode {
  name: string;
  mesh?: FlatMesh;
  translation?: [number, number, number];
  children?: GlbNode[];
}

const FLOAT = 5126, UNSIGNED_BYTE = 5121, UNSIGNED_SHORT = 5123;
const ARRAY_BUFFER = 34962, ELEMENT_ARRAY_BUFFER = 34963;

export function writeGlb(roots: GlbNode[]): Uint8Array {
  const binParts: Uint8Array[] = [];
  let binLength = 0;
  const bufferViews: any[] = [], accessors: any[] = [], meshes: any[] = [], nodes: any[] = [];

  const pushView = (bytes: Uint8Array, target: number): number => {
    const pad = (4 - (binLength % 4)) % 4; // every view 4-byte aligned
    if (pad) { binParts.push(new Uint8Array(pad)); binLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: binLength, byteLength: bytes.byteLength, target });
    binParts.push(bytes); binLength += bytes.byteLength;
    return bufferViews.length - 1;
  };
  const u8 = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

  const addMesh = (name: string, m: FlatMesh): number => {
    const count = m.positions.length / 3;
    const b = bounds(m);
    const pos = accessors.push({ bufferView: pushView(u8(m.positions), ARRAY_BUFFER), componentType: FLOAT, count, type: 'VEC3', min: b.min, max: b.max }) - 1;
    const nrm = accessors.push({ bufferView: pushView(u8(m.normals), ARRAY_BUFFER), componentType: FLOAT, count, type: 'VEC3' }) - 1;
    // COLOR_0 as normalized UNSIGNED_BYTE VEC4 (allowed by the spec; what most exporters emit)
    const col = accessors.push({ bufferView: pushView(u8(m.colors), ARRAY_BUFFER), componentType: UNSIGNED_BYTE, normalized: true, count, type: 'VEC4' }) - 1;
    const idx = accessors.push({ bufferView: pushView(u8(m.indices), ELEMENT_ARRAY_BUFFER), componentType: UNSIGNED_SHORT, count: m.indices.length, type: 'SCALAR' }) - 1;
    meshes.push({ name, primitives: [{ attributes: { POSITION: pos, NORMAL: nrm, COLOR_0: col }, indices: idx, material: 0, mode: 4 }] });
    return meshes.length - 1;
  };

  const addNode = (n: GlbNode): number => {
    const node: any = { name: n.name };
    if (n.translation) node.translation = n.translation;
    if (n.mesh) node.mesh = addMesh(n.name, n.mesh);
    const index = nodes.push(node) - 1;
    if (n.children?.length) node.children = n.children.map(addNode);
    return index;
  };
  const sceneNodes = roots.map(addNode);

  const json = {
    asset: { version: '2.0', generator: 'build-party probe glb writer' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: sceneNodes }],
    nodes, meshes, accessors, bufferViews,
    buffers: [{ byteLength: 0 }],
    // white base colour so COLOR_0 drives the albedo; fully rough, non-metal = flat matte look
    materials: [{ name: 'VertexColor', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 } }],
  };
  const binPad = (4 - (binLength % 4)) % 4;
  const totalBin = binLength + binPad;
  json.buffers[0]!.byteLength = binLength;

  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytes.length + jsonPad).fill(0x20);
  jsonChunk.set(jsonBytes);

  const total = 12 + 8 + jsonChunk.length + 8 + totalBin;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonChunk.length, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.set(jsonChunk, 20);
  let o = 20 + jsonChunk.length;
  dv.setUint32(o, totalBin, true);
  dv.setUint32(o + 4, 0x004e4942, true); // 'BIN\0'
  o += 8;
  for (const part of binParts) { out.set(part, o); o += part.byteLength; }
  return out;
}

/** Minimal structural validation (header, chunk types, accessor ranges). Throws on error. */
export function validateGlb(bytes: Uint8Array): { json: any; binLength: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('bad magic');
  if (dv.getUint32(4, true) !== 2) throw new Error('bad version');
  if (dv.getUint32(8, true) !== bytes.byteLength) throw new Error('length mismatch');
  const jl = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a) throw new Error('first chunk not JSON');
  if (jl % 4) throw new Error('JSON chunk not 4-aligned');
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jl)));
  const bo = 20 + jl;
  const bl = dv.getUint32(bo, true);
  if (dv.getUint32(bo + 4, true) !== 0x004e4942) throw new Error('second chunk not BIN');
  if (json.buffers[0].byteLength > bl) throw new Error('buffer larger than BIN chunk');
  const size: Record<number, number> = { 5126: 4, 5121: 1, 5123: 2 };
  const comps: Record<string, number> = { SCALAR: 1, VEC3: 3, VEC4: 4 };
  for (const a of json.accessors) {
    const v = json.bufferViews[a.bufferView];
    const need = a.count * size[a.componentType]! * comps[a.type]!;
    if (need > v.byteLength) throw new Error(`accessor overruns view`);
    if (v.byteOffset + v.byteLength > json.buffers[0].byteLength) throw new Error('view overruns buffer');
  }
  return { json, binLength: bl };
}
