/**
 * Release covers: validation of an uploaded cover picture and the designed-fallback look.
 *
 * Upload (`POST /api/releases/:releaseId/cover`, see routes.ts): raw PNG / WebP body. The type is
 * decided by magic bytes and must match the declared Content-Type; the decoded header must give a
 * size inside {@link RELEASE_COVER}; the byte size is capped (express.raw refuses larger bodies before
 * they are buffered, this re-checks). Stored as a content-addressed `preview` blob on the world's disk,
 * the same path revision thumbnails use, so it works in local and Archil storage modes alike.
 *
 * Look: {@link coverLookOf} of the scrubbed release state, cached in `releases.cover_look`.
 */
import { CoverLook, coverLookOf, RELEASE_COVER } from "@buildparty/protocol";
import type { Queryable } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import type { DiskWorldStorage } from "../storage/disk-storage.js";
import { loadWorldState } from "../world/codec.js";
import { imageDimensions, sniffReferenceImage } from "../orchestrator/reference-images.js";
import { loadReleaseContent } from "./loader.js";

export type CoverMime = (typeof RELEASE_COVER.mimes)[number];

/** Image type by magic bytes (PNG / WebP / JPEG are recognised; only PNG and WebP are covers). */
export function sniffCover(b: Uint8Array): "image/png" | "image/webp" | "image/jpeg" | null {
  return sniffReferenceImage(b);
}

/**
 * Validate an uploaded cover: non-empty, at most `RELEASE_COVER.maxBytes`, PNG or WebP by content
 * (matching the declared Content-Type), with a readable header between the min and max size.
 */
export function checkCoverImage(bytes: Uint8Array, declared: string | undefined): { mime: CoverMime; width: number; height: number } {
  if (bytes.byteLength === 0) throw new ApiError(400, "invalidRequest", "The cover picture is empty.");
  if (bytes.byteLength > RELEASE_COVER.maxBytes) throw new ApiError(413, "payloadTooLarge", `Cover pictures must be at most ${RELEASE_COVER.maxBytes / 1024} KiB.`);
  const sniffed = sniffCover(bytes);
  const want = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (!sniffed || sniffed === "image/jpeg" || sniffed !== want) {
    throw new ApiError(415, "unsupportedMediaType", "Cover pictures must be PNG or WebP (checked by content, and it must match the Content-Type).", { detected: sniffed });
  }
  const dims = imageDimensions(bytes, sniffed);
  if (!dims) throw new ApiError(415, "unsupportedMediaType", "The picture's header could not be read.", { detected: sniffed });
  const { width, height } = dims;
  if (width < RELEASE_COVER.minWidth || height < RELEASE_COVER.minHeight || width > RELEASE_COVER.maxWidth || height > RELEASE_COVER.maxHeight) {
    throw new ApiError(400, "invalidRequest", `Cover pictures must be between ${RELEASE_COVER.minWidth}x${RELEASE_COVER.minHeight} and ${RELEASE_COVER.maxWidth}x${RELEASE_COVER.maxHeight} pixels.`, { width, height });
  }
  return { mime: sniffed, width, height };
}

/** Cache-Control for a cover response: immutable only when the URL names the current picture. */
export function coverCacheControl(visibility: "private" | "link" | "public", hash: string, v: unknown): string {
  const scope = visibility === "public" ? "public" : "private";
  const current = typeof v === "string" && v.length >= 8 && hash.replace(/^sha256:/, "").startsWith(v);
  return current ? `${scope}, max-age=31536000, immutable` : `${scope}, max-age=300`;
}

/** A stored look, if it still parses (older or hand-edited rows are recomputed). */
export function parseLook(raw: unknown): CoverLook | null {
  const r = CoverLook.safeParse(raw);
  return r.success ? r.data : null;
}

const inflight = new Map<string, Promise<CoverLook | null>>();
const failedAt = new Map<string, number>();

/**
 * The look of a release: computed from its (scrubbed) release state and stored in
 * `releases.cover_look`. Null when the release can't be loaded (retried after 10 minutes).
 * Concurrent callers share one computation.
 */
export function computeReleaseLook(db: Queryable, storage: DiskWorldStorage, releaseId: string): Promise<CoverLook | null> {
  const known = inflight.get(releaseId);
  if (known) return known;
  const failed = failedAt.get(releaseId);
  if (failed && Date.now() - failed < 600_000) return Promise.resolve(null);
  const run = (async () => {
    try {
      const content = await loadReleaseContent(db, storage, releaseId);
      if (!content) return null;
      const { state } = await loadWorldState(content.disk, content.manifest);
      const look = coverLookOf(state);
      await db.query(`UPDATE releases SET cover_look = $2 WHERE id = $1`, [releaseId, JSON.stringify(look)]);
      failedAt.delete(releaseId);
      return look;
    } catch {
      failedAt.set(releaseId, Date.now());
      if (failedAt.size > 10_000) failedAt.clear();
      return null;
    } finally {
      inflight.delete(releaseId);
    }
  })();
  inflight.set(releaseId, run);
  return run;
}

/**
 * Fill in missing looks for `rows` (at most `max` computations per call, so one gallery page never
 * waits on many release loads; the rest are filled by later reads). Mutates `coverLook` on the rows.
 */
export async function fillLooks<R extends { id: string; coverLook: unknown }>(db: Queryable, storage: DiskWorldStorage, rows: R[], max = 4): Promise<void> {
  const missing = rows.filter((r) => !parseLook(r.coverLook)).slice(0, max);
  await Promise.all(
    missing.map(async (r) => {
      const look = await computeReleaseLook(db, storage, r.id);
      if (look) r.coverLook = look;
    }),
  );
}
