/**
 * Content-addressed blob kinds of the world disk layout. `<hash>` in a key is the 64-hex part of
 * `sha256:<hex>` (colons are not portable in file names).
 *
 *   objects/<hash>.json   terrain/<hash>.bin    models/<hash>.glb     textures/<hash>.ktx2
 *   audio/<hash>.ogg      animations/<hash>.glb behaviours/<hash>.json recipes/<hash>.json
 *   previews/<hash>.png | previews/<hash>.webp       collision/<hash>.bin (BPCM v1 meshes)
 *
 * Collision meshes used to be stored as `terrain` blobs (no magic check). They now have their own
 * `collision` kind with a strict header check; lookups for `collision` also look under `terrain`
 * so older disks keep working (see `blobLookupKinds`).
 */
import type { AssetKind } from "@buildparty/protocol";
import { InvalidError, LimitExceededError } from "../core/errors.js";
import { hashHex } from "../core/hash.js";

export const BLOB_KIND_NAMES = ["object", "terrain", "model", "texture", "audio", "animation", "behaviour", "recipe", "preview", "collision"] as const;
export type BlobKind = (typeof BLOB_KIND_NAMES)[number];

interface KindSpec {
  dir: string;
  /** Allowed extensions with their MIME type; the first is the default. */
  formats: { ext: string; mime: string; magic?: (b: Uint8Array) => boolean }[];
  /** JSON kinds must parse as UTF-8 JSON. */
  json: boolean;
  defaultMaxBytes: number;
}

const MiB = 1024 * 1024;
const startsWith = (b: Uint8Array, sig: number[], at = 0) => b.byteLength >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

const isGlb = (b: Uint8Array) => startsWith(b, ascii("glTF"));
const isKtx2 = (b: Uint8Array) => startsWith(b, [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
const isOgg = (b: Uint8Array) => startsWith(b, ascii("OggS"));
const isPng = (b: Uint8Array) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isWebp = (b: Uint8Array) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8);

/** `BPCM` collision mesh header: magic, version, vertex count, index count (u32 LE each). */
export const COLLISION_MAGIC = "BPCM";
export const COLLISION_VERSION = 1;
export const COLLISION_MAX_VERTICES = 1_000_000;
/**
 * BPCM v1 (encoding owned by `@buildparty/procgen` `encodeCollisionMesh`): 16-byte header
 * `"BPCM" u32 version=1, u32 vertexCount, u32 indexCount` then `vertexCount*3` f32 and
 * `indexCount` u32 (little endian). Checked here: magic, version, counts within bounds,
 * `indexCount % 3 == 0`, the exact byte length implied by the header, finite vertices and
 * in-range indices.
 */
export function isCollisionMesh(b: Uint8Array): boolean {
  if (b.byteLength < 16 || !startsWith(b, ascii(COLLISION_MAGIC))) return false;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(4, true) !== COLLISION_VERSION) return false;
  const nv = dv.getUint32(8, true);
  const ni = dv.getUint32(12, true);
  if (nv > COLLISION_MAX_VERTICES || ni > COLLISION_MAX_VERTICES * 3 || ni % 3 !== 0) return false;
  if (16 + nv * 12 + ni * 4 !== b.byteLength) return false;
  for (let i = 0; i < nv * 3; i++) if (!Number.isFinite(dv.getFloat32(16 + i * 4, true))) return false;
  const io = 16 + nv * 12;
  for (let i = 0; i < ni; i++) if (dv.getUint32(io + i * 4, true) >= nv) return false;
  return true;
}

export const BLOB_KINDS: Record<BlobKind, KindSpec> = {
  object: { dir: "objects", formats: [{ ext: "json", mime: "application/json" }], json: true, defaultMaxBytes: 16 * MiB },
  terrain: { dir: "terrain", formats: [{ ext: "bin", mime: "application/octet-stream" }], json: false, defaultMaxBytes: 64 * MiB },
  model: { dir: "models", formats: [{ ext: "glb", mime: "model/gltf-binary", magic: isGlb }], json: false, defaultMaxBytes: 64 * MiB },
  texture: { dir: "textures", formats: [{ ext: "ktx2", mime: "image/ktx2", magic: isKtx2 }], json: false, defaultMaxBytes: 32 * MiB },
  audio: { dir: "audio", formats: [{ ext: "ogg", mime: "audio/ogg", magic: isOgg }], json: false, defaultMaxBytes: 16 * MiB },
  animation: { dir: "animations", formats: [{ ext: "glb", mime: "model/gltf-binary", magic: isGlb }], json: false, defaultMaxBytes: 32 * MiB },
  behaviour: { dir: "behaviours", formats: [{ ext: "json", mime: "application/json" }], json: true, defaultMaxBytes: 1 * MiB },
  recipe: { dir: "recipes", formats: [{ ext: "json", mime: "application/json" }], json: true, defaultMaxBytes: 1 * MiB },
  preview: {
    dir: "previews",
    formats: [
      { ext: "png", mime: "image/png", magic: isPng },
      { ext: "webp", mime: "image/webp", magic: isWebp },
    ],
    json: false,
    defaultMaxBytes: 8 * MiB,
  },
  collision: { dir: "collision", formats: [{ ext: "bin", mime: "application/octet-stream", magic: isCollisionMesh }], json: false, defaultMaxBytes: 32 * MiB },
};

/**
 * Kinds to search when looking up a blob of `kind`: collision meshes written before the
 * `collision` kind existed live under `terrain/`.
 */
export function blobLookupKinds(kind: BlobKind): BlobKind[] {
  return kind === "collision" ? ["collision", "terrain"] : [kind];
}

export type BlobLimits = Partial<Record<BlobKind, number>>;

export function isBlobKind(k: unknown): k is BlobKind {
  return typeof k === "string" && (BLOB_KIND_NAMES as readonly string[]).includes(k);
}

/** Key(s) a blob of `kind` with `hash` may live at (previews have two). */
export function blobKeys(kind: BlobKind, hash: string): string[] {
  const hex = hashHex(hash);
  const spec = BLOB_KINDS[kind];
  return spec.formats.map((f) => `${spec.dir}/${hex}.${f.ext}`);
}

/** Parse a layout key back to `{ kind, hex, ext }`; null when it is not a blob key. */
export function parseBlobKey(key: string): { kind: BlobKind; hex: string; ext: string } | null {
  const m = /^([a-z]+)\/([0-9a-f]{64})\.([a-z0-9]+)$/.exec(key);
  if (!m) return null;
  for (const kind of BLOB_KIND_NAMES) {
    const spec = BLOB_KINDS[kind];
    if (spec.dir === m[1] && spec.formats.some((f) => f.ext === m[3])) return { kind, hex: m[2]!, ext: m[3]! };
  }
  return null;
}

/**
 * Validate bytes for a kind (size, magic bytes, JSON-ness, declared MIME) and pick the format.
 * Throws InvalidError / LimitExceededError.
 */
export function checkBlob(kind: BlobKind, bytes: Uint8Array, opts: { mime?: string; limits?: BlobLimits } = {}): { ext: string; mime: string } {
  const spec = BLOB_KINDS[kind];
  if (!spec) throw new InvalidError(`unknown blob kind ${JSON.stringify(kind)}`);
  const max = opts.limits?.[kind] ?? spec.defaultMaxBytes;
  if (bytes.byteLength > max) throw new LimitExceededError(`${kind} blob is ${bytes.byteLength} bytes (limit ${max})`);
  if (bytes.byteLength === 0) throw new InvalidError(`${kind} blob is empty`);
  let candidates = spec.formats;
  if (opts.mime !== undefined) {
    candidates = candidates.filter((f) => f.mime === opts.mime);
    if (candidates.length === 0) throw new InvalidError(`${kind} blobs cannot be ${opts.mime} (allowed: ${spec.formats.map((f) => f.mime).join(", ")})`);
  }
  const format = candidates.find((f) => !f.magic || f.magic(bytes));
  if (!format) throw new InvalidError(`${kind} blob does not look like ${candidates.map((f) => f.ext).join("/")} (magic bytes)`);
  if (spec.json) {
    try {
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new InvalidError(`${kind} blob is not UTF-8 JSON`);
    }
  }
  return { ext: format.ext, mime: format.mime };
}

/** Which blob kinds may hold an asset of a protocol `AssetKind`. */
export function blobKindsForAsset(kind: AssetKind): BlobKind[] {
  switch (kind) {
    case "model":
      return ["model", "animation"];
    case "texture":
      return ["texture"];
    case "recipe":
      return ["recipe"];
    case "prefab":
    case "snapshot":
      return ["object"];
    case "behaviour":
      return ["behaviour"];
    case "heightfield":
      return ["terrain"];
    case "audio":
      return ["audio"];
    case "thumbnail":
      return ["preview"];
    default:
      return [...BLOB_KIND_NAMES];
  }
}
