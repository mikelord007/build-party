/** `BPCM` v1 collision meshes (encoding owned by @buildparty/procgen `encodeCollisionMesh`). */
import { encodeCollisionMesh } from "@buildparty/procgen";
import { WorkerError } from "../runtime/errors.js";

const MAGIC = 0x4d435042; // "BPCM"
const MAX_VERTS = 1_000_000;

export function decodeCollisionMesh(bytes: Uint8Array): { vertices: Float32Array; indices: Uint32Array } {
  if (bytes.byteLength < 16) throw new WorkerError("glbInvalid", "collision mesh truncated");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC || dv.getUint32(4, true) !== 1) throw new WorkerError("glbInvalid", "not a BPCM v1 collision mesh");
  const nv = dv.getUint32(8, true);
  const ni = dv.getUint32(12, true);
  if (nv > MAX_VERTS || ni > MAX_VERTS * 3 || ni % 3 !== 0 || 16 + nv * 12 + ni * 4 !== bytes.byteLength) throw new WorkerError("glbInvalid", "collision mesh header does not match its size");
  const vertices = new Float32Array(nv * 3);
  for (let i = 0; i < nv * 3; i++) {
    const v = dv.getFloat32(16 + i * 4, true);
    if (!Number.isFinite(v)) throw new WorkerError("glbInvalid", "collision mesh has a non-finite vertex");
    vertices[i] = v;
  }
  const o = 16 + nv * 12;
  const indices = new Uint32Array(ni);
  for (let i = 0; i < ni; i++) {
    const k = dv.getUint32(o + i * 4, true);
    if (k >= nv) throw new WorkerError("glbInvalid", "collision mesh index out of range");
    indices[i] = k;
  }
  return { vertices, indices };
}

export { encodeCollisionMesh };
