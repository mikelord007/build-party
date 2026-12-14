/**
 * Reference images for image-to-3D (`generateModel` with `referenceImage`).
 *
 *   POST /api/worlds/:worldId/branches/:branchId/reference-images   (role: prompt, same as job submit)
 *     Content-Type: image/png | image/jpeg | image/webp, raw bytes, at most 4 MiB
 *     -> 201 { hash: "sha256:<hex>", mime, bytes, width?, height? }
 *
 * - The image type is decided by magic bytes; the declared Content-Type must agree with them.
 * - Stored content-addressed on the world's disk (PNG / WebP as `preview` blobs; JPEG as an opaque
 *   binary blob, because the world-disk `preview` kind has no JPEG format yet). Nothing references it
 *   from a revision manifest, so the asset gateway never serves it: it stays private to the uploader.
 * - A `reference_images` row records (world, uploader, hash); a job submit may only name a hash the
 *   caller uploaded for that world.
 * - Raw (non-JSON) bodies are allowed on this one route by `requireJsonBody` (image/* bodies need a
 *   CORS preflight, so cross-site forms still cannot send them; the Origin check still applies).
 */
import type { BlobKind } from "@buildparty/archil";
import type { Queryable } from "../db/db.js";
import { ApiError } from "../http/errors.js";

export const REFERENCE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const REFERENCE_IMAGE_MAX_DIMENSION = 8192;
export const REFERENCE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ReferenceImageMime = (typeof REFERENCE_IMAGE_TYPES)[number];

/** Job-option record of the job's reference image (agent_job_state.options.referenceImage). */
export interface ReferenceImageRef {
  hash: string;
  mime: ReferenceImageMime;
  blobKind: BlobKind;
  bytes: number;
  width: number | null;
  height: number | null;
}

const HASH = /^sha256:[0-9a-f]{64}$/;
const ascii = (b: Uint8Array, at: number, s: string) => b.byteLength >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
const be16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const be32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
const le16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const le24 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);

/** Image type by magic bytes (never by the declared Content-Type). */
export function sniffReferenceImage(b: Uint8Array): ReferenceImageMime | null {
  if (b.byteLength >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return "image/png";
  if (b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return "image/webp";
  return null;
}

/** Pixel size from the image header; null when the header is truncated or malformed. */
export function imageDimensions(b: Uint8Array, mime: ReferenceImageMime): { width: number; height: number } | null {
  if (mime === "image/png") {
    if (b.byteLength < 24 || !ascii(b, 12, "IHDR")) return null;
    return { width: be32(b, 16), height: be32(b, 20) };
  }
  if (mime === "image/webp") {
    if (ascii(b, 12, "VP8X") && b.byteLength >= 30) return { width: 1 + le24(b, 24), height: 1 + le24(b, 27) };
    if (ascii(b, 12, "VP8L") && b.byteLength >= 25 && b[20] === 0x2f) {
      return { width: 1 + (((b[22]! & 0x3f) << 8) | b[21]!), height: 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6)) };
    }
    if (ascii(b, 12, "VP8 ") && b.byteLength >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    return null;
  }
  // JPEG: walk the marker segments to the first start-of-frame.
  let i = 2;
  while (i + 3 < b.byteLength) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) {
      i += 1;
      continue;
    }
    if ((m >= 0xd0 && m <= 0xd9) || m === 0x01) {
      i += 2;
      continue;
    }
    const len = be16(b, i + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (i + 9 > b.byteLength) return null;
      return { width: be16(b, i + 7), height: be16(b, i + 5) };
    }
    i += 2 + len;
  }
  return null;
}

/** World-disk blob kind for a reference image (the `preview` kind only knows PNG and WebP). */
export function referenceBlobKind(mime: ReferenceImageMime): BlobKind {
  return mime === "image/jpeg" ? "terrain" : "preview";
}

/**
 * Validate an uploaded body: type by magic bytes (must match the declared Content-Type), size,
 * and a readable header with sane dimensions. Throws typed ApiErrors.
 */
export function checkReferenceImage(bytes: Uint8Array, declared: string | undefined): { mime: ReferenceImageMime; width: number; height: number } {
  if (bytes.byteLength === 0) throw new ApiError(400, "invalidRequest", "The image is empty.");
  if (bytes.byteLength > REFERENCE_IMAGE_MAX_BYTES) throw new ApiError(413, "payloadTooLarge", `Reference images must be at most ${REFERENCE_IMAGE_MAX_BYTES / (1024 * 1024)} MB.`);
  const mime = sniffReferenceImage(bytes);
  const want = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (!mime || mime !== want) throw new ApiError(415, "unsupportedMediaType", "Reference images must be PNG, JPEG or WebP (checked by content, and it must match the Content-Type).", { detected: mime });
  const dims = imageDimensions(bytes, mime);
  if (!dims) throw new ApiError(415, "unsupportedMediaType", "The image header could not be read.", { detected: mime });
  if (dims.width < 1 || dims.height < 1 || dims.width > REFERENCE_IMAGE_MAX_DIMENSION || dims.height > REFERENCE_IMAGE_MAX_DIMENSION) {
    throw new ApiError(400, "invalidRequest", `Reference images must be between 1 and ${REFERENCE_IMAGE_MAX_DIMENSION} pixels on each side.`, { width: dims.width, height: dims.height });
  }
  return { mime, ...dims };
}

export async function recordReferenceImage(q: Queryable, r: { worldId: string; branchId: string; userId: string } & ReferenceImageRef): Promise<void> {
  await q.query(
    `INSERT INTO reference_images (world_id, uploaded_by, hash, branch_id, mime, blob_kind, bytes, width, height)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (world_id, uploaded_by, hash) DO UPDATE SET branch_id = EXCLUDED.branch_id, created_at = now()`,
    [r.worldId, r.userId, r.hash, r.branchId, r.mime, r.blobKind, r.bytes, r.width, r.height],
  );
}

/**
 * Resolve a job submit's `referenceImage` (a hash the caller uploaded for this world). Unknown,
 * malformed and other users' / other worlds' hashes are all the same 400.
 */
export async function resolveReferenceImage(q: Queryable, a: { worldId: string; userId: string; hash: unknown }): Promise<ReferenceImageRef> {
  const unknown = () => new ApiError(400, "invalidRequest", "Unknown reference image: upload it to this world first.", { reason: "unknownReferenceImage" });
  if (typeof a.hash !== "string" || !HASH.test(a.hash)) throw unknown();
  const r = await q.query<ReferenceImageRef>(
    `SELECT hash, mime, blob_kind AS "blobKind", bytes, width, height FROM reference_images WHERE world_id = $1 AND uploaded_by = $2 AND hash = $3`,
    [a.worldId, a.userId, a.hash],
  );
  const row = r.rows[0];
  if (!row) throw unknown();
  return row;
}
