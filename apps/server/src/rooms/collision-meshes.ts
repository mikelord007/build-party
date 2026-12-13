import type { WorldDisk } from "@buildparty/archil";
import type { MeshData } from "@buildparty/simulation";

const MAGIC = 0x4d435042; // "BPCM"
const MAX_VERTS = 1_000_000;

/** Decode a `BPCM` v1 collision mesh (header: magic, version, vertex count, index count; f32 xyz; u32 indices). */
export function decodeBpcm(bytes: Uint8Array): MeshData | null {
  if (bytes.byteLength < 16) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC || dv.getUint32(4, true) !== 1) return null;
  const nv = dv.getUint32(8, true);
  const ni = dv.getUint32(12, true);
  if (nv > MAX_VERTS || ni > MAX_VERTS * 3 || ni % 3 !== 0 || 16 + nv * 12 + ni * 4 !== bytes.byteLength) return null;
  const vertices = new Float32Array(nv * 3);
  for (let i = 0; i < nv * 3; i++) {
    const v = dv.getFloat32(16 + i * 4, true);
    if (!Number.isFinite(v)) return null;
    vertices[i] = v;
  }
  const o = 16 + nv * 12;
  const indices = new Uint32Array(ni);
  for (let i = 0; i < ni; i++) {
    const k = dv.getUint32(o + i * 4, true);
    if (k >= nv) return null;
    indices[i] = k;
  }
  return { vertices, indices };
}

/**
 * `meshProxy` colliders for the room's physics: resolved synchronously from a cache that is filled
 * asynchronously from the world disk (`collision` blobs, hash-verified by archil). Until a mesh is
 * loaded the physics world uses the entity's bounds box; `onLoaded` lets the room re-sync.
 */
export class CollisionMeshCache {
  private readonly meshes = new Map<string, MeshData | null>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly disk: () => WorldDisk | null,
    private readonly onLoaded: () => void,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  readonly resolve = (hash: string): MeshData | null => {
    if (this.meshes.has(hash)) return this.meshes.get(hash) ?? null;
    this.request(hash);
    return null;
  };

  private request(hash: string): void {
    if (this.inFlight.has(hash) || this.meshes.size > 4_096) return;
    const disk = this.disk();
    if (!disk) return;
    this.inFlight.add(hash);
    disk
      .getBlob(hash, "collision")
      .then((bytes) => {
        const m = decodeBpcm(bytes);
        this.meshes.set(hash, m);
        if (m) this.onLoaded();
      })
      .catch((err: unknown) => {
        this.meshes.set(hash, null); // missing / corrupt: keep the bounds box
        this.onError(err);
      })
      .finally(() => this.inFlight.delete(hash));
  }

  /** Resolves when no loads are in flight (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 400 && this.inFlight.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
  }
}
