/** Minimal GLB reader (for round-trip tests, previews and the validator). */
import { CHUNK_BIN, CHUNK_JSON, GLB_MAGIC } from "./writer.js";
import { utf8Decode } from "../util/utf8.js";

export type GltfJson = Record<string, unknown> & {
  asset?: { version?: string; generator?: string };
  nodes?: Record<string, unknown>[];
  meshes?: { name?: string; primitives: Record<string, unknown>[] }[];
  accessors?: Record<string, unknown>[];
  bufferViews?: Record<string, unknown>[];
  materials?: Record<string, unknown>[];
  animations?: Record<string, unknown>[];
  extras?: Record<string, unknown>;
};

export interface ParsedGlb {
  json: GltfJson;
  bin: Uint8Array | null;
}

export class GlbParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlbParseError";
  }
}

export function parseGlb(bytes: Uint8Array): ParsedGlb {
  if (bytes.byteLength < 20) throw new GlbParseError("truncated");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new GlbParseError("bad magic");
  if (dv.getUint32(4, true) !== 2) throw new GlbParseError("unsupported version");
  const total = dv.getUint32(8, true);
  if (total !== bytes.byteLength) throw new GlbParseError("length mismatch");
  let off = 12;
  let json: GltfJson | null = null;
  let bin: Uint8Array | null = null;
  while (off < total) {
    const len = dv.getUint32(off, true);
    const type = dv.getUint32(off + 4, true);
    const start = off + 8;
    if (start + len > total) throw new GlbParseError("chunk overruns file");
    if (type === CHUNK_JSON) json = JSON.parse(utf8Decode(bytes.subarray(start, start + len)).replace(/[\s\u0000]+$/, "")) as GltfJson;
    else if (type === CHUNK_BIN) bin = bytes.subarray(start, start + len);
    off = start + len;
  }
  if (!json) throw new GlbParseError("missing JSON chunk");
  return { json, bin };
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** Decode an accessor into a typed array (tightly packed views only, which is what we write). */
export function readAccessor(g: ParsedGlb, index: number): Float32Array | Uint8Array | Uint16Array | Uint32Array {
  const a = g.json.accessors?.[index];
  if (!a || !g.bin) throw new GlbParseError(`accessor ${index} missing`);
  const view = g.json.bufferViews?.[a["bufferView"] as number];
  if (!view) throw new GlbParseError(`bufferView for accessor ${index} missing`);
  const count = (a["count"] as number) * (COMPONENTS[a["type"] as string] ?? 1);
  const offset = ((view["byteOffset"] as number | undefined) ?? 0) + ((a["byteOffset"] as number | undefined) ?? 0);
  const buf = g.bin.slice(offset, offset + (view["byteLength"] as number));
  switch (a["componentType"]) {
    case 5126:
      return new Float32Array(buf.buffer, 0, count);
    case 5121:
      return new Uint8Array(buf.buffer, 0, count);
    case 5123:
      return new Uint16Array(buf.buffer, 0, count);
    case 5125:
      return new Uint32Array(buf.buffer, 0, count);
    default:
      throw new GlbParseError(`unsupported componentType ${String(a["componentType"])}`);
  }
}

export interface ReadPrimitive {
  positions: Float32Array;
  normals: Float32Array | null;
  colours: Uint8Array | null;
  indices: Uint16Array | Uint32Array | null;
  material: number | null;
}

/** All primitives of a mesh, decoded. */
export function readMesh(g: ParsedGlb, meshIndex: number): ReadPrimitive[] {
  const mesh = g.json.meshes?.[meshIndex];
  if (!mesh) throw new GlbParseError(`mesh ${meshIndex} missing`);
  return mesh.primitives.map((p) => {
    const attrs = p["attributes"] as Record<string, number>;
    const ind = p["indices"] as number | undefined;
    return {
      positions: readAccessor(g, attrs["POSITION"]!) as Float32Array,
      normals: attrs["NORMAL"] !== undefined ? (readAccessor(g, attrs["NORMAL"]) as Float32Array) : null,
      colours: attrs["COLOR_0"] !== undefined ? (readAccessor(g, attrs["COLOR_0"]) as Uint8Array) : null,
      indices: ind !== undefined ? (readAccessor(g, ind) as Uint16Array | Uint32Array) : null,
      material: (p["material"] as number | undefined) ?? null,
    };
  });
}
