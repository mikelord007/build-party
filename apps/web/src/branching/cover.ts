/**
 * Cover pictures for publish and named saves (review P0-03): a real 3D picture from the live view
 * (`WorldView.captureCover`), uploaded through the existing revision-thumbnail route
 * (POST /api/worlds/:w/branches/:b/revisions/:n/thumbnail, PNG or WebP, at most 256 KiB decoded).
 * When the 3D picture can't be taken (no WebGL, capture failed, or the version isn't the one on
 * screen) the top-down map is the fallback.
 */
import type { WorldState } from "@buildparty/protocol";
import type { CoverCapture, WorldView } from "../engine/worldView";
import { COVER_SIZE, type EncodedImage, blobToBase64, encodeForUpload } from "../engine/coverCapture";
import { branchingApi } from "./api";
import { drawTopDown } from "./topdown";

export type CoverSource = "render" | "map";

export interface CoverImage extends EncodedImage {
  source: CoverSource;
}

/** The 3D picture of the live world, or null when it can't be taken. */
export async function liveCover(view: WorldView | null | undefined): Promise<CoverImage | null> {
  if (!view || typeof view.captureCover !== "function") return null;
  let shot: CoverCapture | null = null;
  try {
    shot = await view.captureCover({ width: COVER_SIZE.width, height: COVER_SIZE.height });
  } catch {
    shot = null;
  }
  return shot ? { blob: shot.blob, mime: shot.mime, width: shot.width, height: shot.height, source: "render" } : null;
}

/** The top-down map of a state as an uploadable image (fallback). */
export async function mapCover(state: WorldState): Promise<CoverImage | null> {
  const c = drawTopDown(state, { width: COVER_SIZE.width, height: COVER_SIZE.height });
  if (!c) return null;
  const img = await encodeForUpload(c);
  return img ? { ...img, source: "map" } : null;
}

/** The best picture for `state`: the live 3D one when `live` (it is what's on screen), else the map. */
export async function bestCover(view: WorldView | null | undefined, state: WorldState, live: boolean): Promise<CoverImage | null> {
  return (live ? await liveCover(view) : null) ?? (await mapCover(state));
}

/** Upload as the thumbnail of `revision`; the content hash, or null when it can't be stored. */
export async function uploadCover(state: Pick<WorldState, "worldId" | "branchId">, revision: number, img: CoverImage): Promise<string | null> {
  try {
    const data = await blobToBase64(img.blob);
    return (await branchingApi.uploadThumbnail(state.worldId, state.branchId, revision, { mime: img.mime, data })).hash;
  } catch {
    return null; // a save or a release without a picture is still a save or a release
  }
}

/**
 * Publish always tries hard to ship a picture: the shown cover (retried once), then a fresh 3D
 * picture, then the top-down map. Returns the uploaded hash and its source, or null when every
 * attempt failed (the release then goes out without a cover rather than not at all).
 */
export async function uploadCoverForPublish(
  view: WorldView | null | undefined,
  state: WorldState,
  revision: number,
  shown: CoverImage | null,
  upload: (img: CoverImage) => Promise<string | null> = (img) => uploadCover(state, revision, img),
): Promise<{ hash: string; source: CoverSource } | null> {
  const tried = new Set<CoverImage>();
  const attempt = async (img: CoverImage | null, times = 1): Promise<{ hash: string; source: CoverSource } | null> => {
    if (!img || tried.has(img)) return null;
    tried.add(img);
    for (let i = 0; i < times; i++) {
      const hash = await upload(img);
      if (hash) return { hash, source: img.source };
    }
    return null;
  };
  return (await attempt(shown, 2)) ?? (await attempt(await liveCover(view))) ?? (await attempt(await mapCover(state)));
}
