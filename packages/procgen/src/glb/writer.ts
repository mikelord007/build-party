/**
 * Binary glTF 2.0 writer. Layout: 12-byte header | JSON chunk (space padded) | BIN chunk (zero padded).
 * Every bufferView starts 4-byte aligned; vertex attributes are tightly packed (no byteStride).
 * Per mesh group: one primitive with POSITION (f32, exact min/max), NORMAL (f32), COLOR_0 (u8x4
 * normalised, linear per spec) and u16/u32 indices. Materials are metallic-roughness factors only
 * (no textures); `extras.slot` names the protocol colour slot that tints them.
 */
import { roundTo } from "../util/dmath.js";
import { hexToRgb, srgbU8ToLinear } from "../util/colour.js";
import type { MaterialDef, MeshData, V3 } from "../mesh/types.js";
import { utf8Encode } from "@buildparty/protocol";

export const GLB_MAGIC = 0x46546c67;
export const CHUNK_JSON = 0x4e4f534a;
export const CHUNK_BIN = 0x004e4942;
const FLOAT = 5126;
const UNSIGNED_BYTE = 5121;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

export interface GlbNode {
  name: string;
  translation?: readonly number[];
  rotation?: readonly number[];
  scale?: readonly number[];
  mesh?: MeshData;
  children?: GlbNode[];
  extras?: Record<string, unknown>;
}

export interface GlbChannel {
  /** Target node name (first node with this name). */
  node: string;
  path: "translation" | "rotation" | "scale";
  times: readonly number[];
  /** Flattened output values (3 or 4 per key). */
  values: readonly number[];
  interpolation?: "LINEAR" | "STEP";
}

export interface GlbAnimation {
  name: string;
  channels: GlbChannel[];
  extras?: Record<string, unknown>;
}

export interface WriteGlbOptions {
  roots: GlbNode[];
  /**
   * Nodes stored in the file but not placed in the scene (instance prototypes, alternate meshes such
   * as crop growth stages). Engines ignore them unless asked for them by name.
   */
  offScene?: GlbNode[];
  animations?: GlbAnimation[];
  /** Asset-level extras (anchors, collision, provenance...). */
  extras?: Record<string, unknown>;
  generator?: string;
  /**
   * COLOR_0 encoding. glTF defines vertex colours as linear (default). `srgb` stores the authored
   * sRGB bytes unchanged for engines that skip the conversion.
   */
  colourSpace?: "linear" | "srgb";
}

type Json = Record<string, unknown>;

class BinWriter {
  parts: Uint8Array[] = [];
  length = 0;
  views: Json[] = [];
  view(bytes: Uint8Array, target?: number): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.parts.push(new Uint8Array(pad));
      this.length += pad;
    }
    const v: Json = { buffer: 0, byteOffset: this.length, byteLength: bytes.byteLength };
    if (target !== undefined) v["target"] = target;
    this.views.push(v);
    this.parts.push(bytes);
    this.length += bytes.byteLength;
    return this.views.length - 1;
  }
}

const u8 = (a: ArrayBufferView): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

function linearFactor(hex: string): V3 {
  const c = hexToRgb(hex);
  return [roundTo(srgbU8ToLinear(c[0] * 255), 6), roundTo(srgbU8ToLinear(c[1] * 255), 6), roundTo(srgbU8ToLinear(c[2] * 255), 6)];
}

function materialJson(key: string, def: MaterialDef): Json {
  const f = linearFactor(def.colour);
  const opacity = def.opacity ?? 1;
  const m: Json = {
    name: key,
    pbrMetallicRoughness: { baseColorFactor: [...f, roundTo(opacity, 4)], metallicFactor: roundTo(def.metalness, 4), roughnessFactor: roundTo(def.roughness, 4) },
    extras: { slot: def.slot, colour: def.colour, ...(def.emissive ? { emissiveIntensity: def.emissive.intensity } : {}) },
  };
  if (def.emissive) {
    const e = linearFactor(def.emissive.colour);
    const k = Math.min(1, def.emissive.intensity);
    m["emissiveFactor"] = [roundTo(e[0] * k, 6), roundTo(e[1] * k, 6), roundTo(e[2] * k, 6)];
  }
  if (opacity < 1) m["alphaMode"] = "BLEND";
  return m;
}

/** Serialise a node tree (+ animations) to GLB bytes. Deterministic for identical input. */
export function writeGlb(opts: WriteGlbOptions): Uint8Array {
  const bin = new BinWriter();
  const accessors: Json[] = [];
  const meshes: Json[] = [];
  const nodes: Json[] = [];
  const materials: Json[] = [];
  const materialIndex = new Map<string, number>();
  const linear = (opts.colourSpace ?? "linear") === "linear";

  const matIdx = (key: string, def: MaterialDef): number => {
    const sig = `${key}|${JSON.stringify(def)}`;
    let i = materialIndex.get(sig);
    if (i === undefined) {
      let name = key;
      let k = 1;
      while (materials.some((m) => m["name"] === name)) name = `${key}_${++k}`;
      i = materials.push(materialJson(name, def)) - 1;
      materialIndex.set(sig, i);
    }
    return i;
  };

  const addMesh = (name: string, m: MeshData): number => {
    const primitives: Json[] = [];
    for (const g of m.groups) {
      const vs = g.vertexStart;
      const vc = g.vertexCount;
      if (vc === 0 || g.indexCount === 0) continue;
      const pos = m.positions.slice(vs * 3, (vs + vc) * 3);
      const nrm = m.normals.slice(vs * 3, (vs + vc) * 3);
      const col = m.colours.slice(vs * 4, (vs + vc) * 4);
      if (linear) {
        for (let i = 0; i < col.length; i++) if (i % 4 !== 3) col[i] = Math.round(srgbU8ToLinear(col[i]!) * 255);
      }
      const min: V3 = [Infinity, Infinity, Infinity];
      const max: V3 = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < pos.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          const v = pos[i + k]!;
          if (v < min[k]!) min[k] = v;
          if (v > max[k]!) max[k] = v;
        }
      }
      const small = vc <= 0xffff;
      const idx = small ? new Uint16Array(g.indexCount) : new Uint32Array(g.indexCount);
      for (let i = 0; i < g.indexCount; i++) idx[i] = m.indices[g.indexStart + i]! - vs;
      const aPos = accessors.push({ bufferView: bin.view(u8(pos), ARRAY_BUFFER), componentType: FLOAT, count: vc, type: "VEC3", min, max }) - 1;
      const aNrm = accessors.push({ bufferView: bin.view(u8(nrm), ARRAY_BUFFER), componentType: FLOAT, count: vc, type: "VEC3" }) - 1;
      const aCol = accessors.push({ bufferView: bin.view(u8(col), ARRAY_BUFFER), componentType: UNSIGNED_BYTE, normalized: true, count: vc, type: "VEC4" }) - 1;
      const aIdx = accessors.push({ bufferView: bin.view(u8(idx), ELEMENT_ARRAY_BUFFER), componentType: small ? UNSIGNED_SHORT : UNSIGNED_INT, count: g.indexCount, type: "SCALAR" }) - 1;
      primitives.push({ attributes: { POSITION: aPos, NORMAL: aNrm, COLOR_0: aCol }, indices: aIdx, material: matIdx(g.material, m.materials[g.material]!), mode: 4 });
    }
    if (primitives.length === 0) return -1;
    return meshes.push({ name, primitives }) - 1;
  };

  const nodeByName = new Map<string, number>();
  const addNode = (n: GlbNode): number => {
    const node: Json = { name: n.name };
    const index = nodes.push(node) - 1;
    if (!nodeByName.has(n.name)) nodeByName.set(n.name, index);
    if (n.translation && n.translation.some((v) => v !== 0)) node["translation"] = n.translation.map((v) => roundTo(v, 6));
    if (n.rotation && !(n.rotation[0] === 0 && n.rotation[1] === 0 && n.rotation[2] === 0 && n.rotation[3] === 1)) node["rotation"] = n.rotation.map((v) => roundTo(v, 9));
    if (n.scale && n.scale.some((v) => v !== 1)) node["scale"] = n.scale.map((v) => roundTo(v, 6));
    if (n.mesh && n.mesh.indices.length > 0) {
      const mi = addMesh(n.name, n.mesh);
      if (mi >= 0) node["mesh"] = mi;
    }
    if (n.extras && Object.keys(n.extras).length) node["extras"] = n.extras;
    if (n.children?.length) node["children"] = n.children.map(addNode);
    return index;
  };
  const sceneNodes = opts.roots.map(addNode);
  for (const n of opts.offScene ?? []) addNode(n);

  const animations: Json[] = [];
  for (const a of opts.animations ?? []) {
    const samplers: Json[] = [];
    const channels: Json[] = [];
    for (const c of a.channels) {
      const node = nodeByName.get(c.node);
      if (node === undefined || c.times.length === 0) continue;
      const width = c.path === "rotation" ? 4 : 3;
      if (c.values.length !== c.times.length * width) throw new Error(`animation '${a.name}' channel ${c.node}.${c.path}: ${c.values.length} values for ${c.times.length} keys`);
      const times = new Float32Array(c.times);
      const values = new Float32Array(c.values);
      let tmin = Infinity;
      let tmax = -Infinity;
      for (const t of times) {
        tmin = Math.min(tmin, t);
        tmax = Math.max(tmax, t);
      }
      const input = accessors.push({ bufferView: bin.view(u8(times)), componentType: FLOAT, count: times.length, type: "SCALAR", min: [tmin], max: [tmax] }) - 1;
      const output = accessors.push({ bufferView: bin.view(u8(values)), componentType: FLOAT, count: times.length, type: width === 4 ? "VEC4" : "VEC3" }) - 1;
      const s = samplers.push({ input, output, interpolation: c.interpolation ?? "LINEAR" }) - 1;
      channels.push({ sampler: s, target: { node, path: c.path } });
    }
    if (channels.length) animations.push({ name: a.name, channels, samplers, ...(a.extras ? { extras: a.extras } : {}) });
  }

  const json: Json = {
    asset: { version: "2.0", generator: opts.generator ?? "@buildparty/procgen" },
    scene: 0,
    scenes: [{ name: "Scene", nodes: sceneNodes }],
    nodes,
  };
  if (meshes.length) json["meshes"] = meshes;
  if (materials.length) json["materials"] = materials;
  if (accessors.length) json["accessors"] = accessors;
  if (bin.views.length) json["bufferViews"] = bin.views;
  if (animations.length) json["animations"] = animations;
  if (bin.length) json["buffers"] = [{ byteLength: bin.length }];
  if (opts.extras) json["extras"] = opts.extras;
  return assembleGlb(json, bin.length ? concat(bin.parts, bin.length) : undefined);
}

function concat(parts: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/** Assemble a GLB container from a JSON document and an optional BIN payload (both padded per spec). */
export function assembleGlb(json: unknown, bin?: Uint8Array): Uint8Array {
  const enc = utf8Encode(JSON.stringify(json));
  const jsonLen = Math.ceil(enc.length / 4) * 4;
  const binLen = bin ? Math.ceil(bin.length / 4) * 4 : 0;
  const total = 12 + 8 + jsonLen + (bin ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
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
