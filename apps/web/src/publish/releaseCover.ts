/**
 * Release covers (gallery thumbnail, play page, link preview).
 *
 * - Automatic cover: a hero shot framed from WORLD DATA (`engine/heroShot.ts`: the densest group of
 *   built things, a raised three-quarter view on the sun side, the group filling ~78% of the height),
 *   rendered at 1280x720 through `WorldView.captureCover` with HUD-only things and avatars hidden,
 *   after models in view have loaded. Encoded WebP (PNG where WebP can't be encoded) under ~200 KB.
 * - "This view": the same render path from the live camera as it is now.
 * - Upload: `POST /api/releases/:releaseId/cover`, raw image body (owner only; the server checks the
 *   type by content, size and dimensions). Never blocks publishing: a failed capture or upload leaves
 *   the release without a picture and the gallery draws its designed fallback art.
 */
import { RELEASE_COVER, type ReleaseCoverResponse, type WorldState } from "@buildparty/protocol";
import type { WorldView } from "../engine/worldView";
import { heroItemsOf, spawnOf } from "../engine/heroShot";
import { DEFAULT_PALETTE, rigForHour } from "../engine/palette";
import { BranchingError } from "../branching/api";

export type ReleaseCoverSource = "auto" | "view";

export interface ReleaseCoverShot {
  blob: Blob;
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
  source: ReleaseCoverSource;
  /** World revision the picture shows. */
  revision: number;
}

/** Inputs of the hero framing for a world state. */
export function heroInputOf(state: Pick<WorldState, "entities" | "rules" | "environment">) {
  return { items: heroItemsOf(state), spawn: spawnOf(state), sunAzimuthDeg: rigForHour(DEFAULT_PALETTE, state.environment.timeOfDay).sunAzimuth };
}

async function shoot(view: WorldView | null | undefined, state: WorldState, source: ReleaseCoverSource): Promise<ReleaseCoverShot | null> {
  if (!view || typeof view.captureCover !== "function") return null;
  try {
    const shot = await view.captureCover({
      width: RELEASE_COVER.width,
      height: RELEASE_COVER.height,
      maxBytes: RELEASE_COVER.targetBytes,
      settle: true,
      hideAvatars: true,
      ...(source === "auto" ? { hero: heroInputOf(state) } : { pose: "current" as const }),
    });
    return shot ? { blob: shot.blob, mime: shot.mime, width: shot.width, height: shot.height, source, revision: state.revision } : null;
  } catch {
    return null;
  }
}

/** The automatic hero shot of the world as it is now (null when it can't be taken). */
export function autoCover(view: WorldView | null | undefined, state: WorldState): Promise<ReleaseCoverShot | null> {
  return shoot(view, state, "auto");
}

/** A picture from the live camera, through the same render path (null when it can't be taken). */
export function viewCover(view: WorldView | null | undefined, state: WorldState): Promise<ReleaseCoverShot | null> {
  return shoot(view, state, "view");
}

/** Upload `shot` as the cover of `releaseId` (owner only). Throws BranchingError on failure. */
export async function uploadReleaseCover(releaseId: string, shot: Pick<ReleaseCoverShot, "blob" | "mime" | "source">, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<ReleaseCoverResponse> {
  let res: Response;
  try {
    res = await fetchImpl(`/api/releases/${encodeURIComponent(releaseId)}/cover?source=${shot.source}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": shot.mime, Accept: "application/json" },
      body: shot.blob,
    });
  } catch {
    throw new BranchingError(null, "offline", "network unavailable");
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    /* empty or not JSON */
  }
  if (!res.ok) {
    const err = ((json as { error?: unknown } | null)?.error ?? {}) as { code?: string; message?: string };
    const ra = Number(res.headers.get("Retry-After"));
    throw new BranchingError(res.status, err.code ?? null, err.message ?? res.statusText, null, Number.isFinite(ra) && ra > 0 ? ra : null);
  }
  if (!json) throw new BranchingError(res.status, "badResponse", "The server sent an empty answer.");
  return json as ReleaseCoverResponse;
}

/** Capture-and-upload that never throws: the uploaded response, or null (the release keeps its art). */
export async function tryUploadCover(releaseId: string, shot: ReleaseCoverShot | null): Promise<ReleaseCoverResponse | null> {
  if (!shot) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await uploadReleaseCover(releaseId, shot);
    } catch (e) {
      // Retry once on a network blip / server hiccup; a refusal (4xx) won't change on retry.
      if (e instanceof BranchingError && e.status !== null && e.status < 500) return null;
    }
  }
  return null;
}

// ------------------------------------------------------------------------- quiet automatic cover

const TRIED_KEY = "bp.autoCover.tried";

/** Release ids this browser already tried to give an automatic cover (so it happens once). */
export function autoCoverTried(storage: Pick<Storage, "getItem"> | null = safeStorage()): Set<string> {
  try {
    const raw = storage?.getItem(TRIED_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string").slice(-200) : []);
  } catch {
    return new Set();
  }
}

export function markAutoCoverTried(releaseId: string, storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage()): void {
  try {
    const s = autoCoverTried(storage);
    s.add(releaseId);
    storage?.setItem(TRIED_KEY, JSON.stringify([...s].slice(-200)));
  } catch {
    /* private mode: it may run again next visit, which is harmless */
  }
}

/**
 * Which of an owner's releases should get a quiet automatic cover now: live, no cover yet, not tried
 * before in this browser, and showing the version that is on screen (so the picture is honest).
 */
export function releasesNeedingAutoCover<R extends { releaseId: string; revision: number; thumbnail: unknown; unpublishedAt: string | null }>(releases: readonly R[], onScreenRevision: number, tried: ReadonlySet<string>): R[] {
  return releases.filter((r) => !r.unpublishedAt && !r.thumbnail && r.revision === onScreenRevision && !tried.has(r.releaseId));
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}
