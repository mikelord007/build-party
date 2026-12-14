/**
 * Typed client for the milestone 6 server routes (apps/server: branching/routes, publish/routes,
 * alternatives/routes, worlds/history-routes restore, the release room ticket). Same origin with the
 * session cookie, like `lib/api.ts`. Errors keep the server's status, code, message and `details`
 * (quota reason, high-cost estimate) so the UI can say exactly what happened (`branchingErrorCopy`).
 *
 * Response shapes come from `@buildparty/protocol` (branching DTOs); routes that have no protocol
 * type (restore, saves list, snapshot, alternatives preview) are typed here from the server source.
 */
import type {
  AlternativeSetDto,
  CompareDto,
  ForkResultDto,
  GalleryPage,
  GalleryPageExt,
  ImportDto,
  LineageNodeDto,
  ReleaseDto,
  ReleaseStateResponse,
  SaveDto,
  WorldImportsResponse,
  WorldState,
} from "@buildparty/protocol";
import { RoomTicketResponse } from "@buildparty/protocol";
import type { ApiClient, RevisionSummary } from "../lib/api";

export type { AlternativeSetDto, AlternativeVariantDto, CompareDto, ForkResultDto, GalleryCardDto, GalleryPage, ImportDto, LineageNodeDto, ReleaseDto, SaveDto } from "@buildparty/protocol";

// ------------------------------------------------------------------------------------- errors

export class BranchingError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string | null,
    message: string,
    readonly details: Record<string, unknown> | null = null,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "BranchingError";
  }
  get offline(): boolean {
    return this.status === null;
  }
}

export interface HighCostEstimate {
  costCategory?: string;
  generations: number;
  estimatedUsd: number;
  thresholdUsd?: number;
  thresholdGenerations?: number;
  alternatives?: number;
}

/** The server's high-cost estimate from a 402 `highCostConfirmationRequired`, if this is one. */
export function highCostEstimateOf(e: unknown): HighCostEstimate | null {
  const d = (e as { details?: unknown } | null)?.details;
  const code = (e as { code?: unknown } | null)?.code;
  if (code !== "highCostConfirmationRequired") return null;
  const est = (d as { estimate?: unknown } | null)?.estimate as Partial<HighCostEstimate> | undefined;
  return {
    ...(est ?? {}),
    generations: typeof est?.generations === "number" ? est.generations : 0,
    estimatedUsd: typeof est?.estimatedUsd === "number" ? est.estimatedUsd : 0,
  };
}

const QUOTA_WORDS: Record<string, string> = {
  savesPerDay: "named saves",
  forksPerDay: "forks",
  "forks and remixesPerDay": "forks and remixes",
  "alternative setsPerDay": "sets of alternatives",
  publishesPerDay: "publishes",
  importsPerDay: "imports",
};

/**
 * One plain sentence for a failed request (spec 0.2: what happened, then what you can do). Quota
 * reasons name the limit; 403 / 409 / 413 / 503 keep the server's own human sentence.
 */
export function branchingErrorCopy(e: unknown, what = "That"): string {
  if (!(e instanceof BranchingError)) return `${what} didn't work this time. Try again.`;
  if (e.offline) return "You're offline. Try again when you're back.";
  const s = e.status ?? 0;
  if (s === 429) {
    const reason = typeof e.details?.["reason"] === "string" ? (e.details["reason"] as string) : null;
    const limit = typeof e.details?.["limit"] === "number" ? (e.details["limit"] as number) : null;
    if (reason && limit !== null) {
      const words = QUOTA_WORDS[reason] ?? reason.replace(/PerDay$/, "").replace(/([A-Z])/g, " $1").toLowerCase();
      return `You've reached today's limit of ${limit} ${words}. It resets within a day.`;
    }
    if (reason?.startsWith("daily")) return e.message;
    return `That's a lot at once. Try again in ${e.retryAfterSec ?? 30} seconds.`;
  }
  if (s === 402) {
    const est = highCostEstimateOf(e);
    return est ? `This needs your OK first: it could start ${est.generations} generation${est.generations === 1 ? "" : "s"} (about $${est.estimatedUsd.toFixed(2)}).` : "This needs your OK first because it is expensive.";
  }
  if (s === 401) return "Your session ended. Open the link again to keep going.";
  if (s === 403 && e.code === "restoreOwnerOnly") return "Only the world's owner can restore a version. You can still visit it, name it or fork it.";
  if (s === 403) return e.message && e.code !== "forbidden" ? e.message : e.message || "Your role here can't do that. Ask the owner.";
  if (s === 404) return "That isn't here any more, or it isn't shared with you.";
  if (s === 409 || s === 413 || s === 503) return e.message || `${what} didn't work this time. Try again.`;
  if (s === 400) return "Something in that request didn't fit. Check it and try again.";
  return `${what} didn't work this time. Nothing was changed. Try again.`;
}

// --------------------------------------------------------------------------------------- DTOs

export interface SavesList {
  worldId: string;
  branchId: string;
  saves: SaveDto[];
}

export interface RevisionRow extends RevisionSummary {
  thumbnail: { hash: string; url: string } | null;
}

export interface RevisionPage {
  head: number;
  revisions: RevisionRow[];
  nextBefore: number | null;
}

export interface StateSnapshot {
  revision: number;
  revisionId: string;
  state: WorldState;
  terrainHeights: string | null;
  assets?: { hash: string; kind: string; bytes: number }[];
}

export interface RestoreResult {
  restored: boolean;
  reason?: string;
  fromRevision?: number;
  revision: number;
  revisionId?: string;
}

export interface PublishResult {
  release: ReleaseDto;
  timings: Record<string, number>;
  scrub: { rewrittenBlobs: number; scannedFiles: number };
}

export interface LineageResult {
  root: LineageNodeDto;
  nodes: number;
  releaseId?: string;
}

export interface AlternativePreview {
  setId: string;
  index: number;
  ephemeral: true;
  baseRevision: number;
  state: WorldState;
  assets: string[];
  assetUrl: string;
}

export interface WorldSummary {
  worldId: string;
  title: string;
  role: string;
  visibility: string;
  ownerName: string;
  headRevision: number;
  lastOpenedAt: string | null;
  updatedAt: string;
  /**
   * The world's latest picture (newest revision with a thumbnail on its default branch). Optional:
   * the server adds it to GET /api/worlds (review P0-03 / P2-11); until then tiles keep their placeholder.
   */
  thumbnail?: { hash?: string; url: string } | null;
  /** Players connected to the world's live draft room right now (additive; 0 when unknown). */
  currentPlayers?: number;
}

export interface WorldDetail {
  world: { worldId: string; title: string; defaultBranchId: string; role: string; ownerId: string; storage?: { provider: string } };
  branches: { branchId: string; name: string; headRevision: number; headRevisionId: string | null }[];
}

export type ImportSource = { worldId: string; branchId?: string; revision: number } | { releaseId: string };

// ------------------------------------------------------------------------------------- client

type Fetch = typeof fetch;
const enc = encodeURIComponent;

export class BranchingApi {
  constructor(
    private readonly base = "/api",
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        credentials: "include",
        headers: body === undefined ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
      const err = ((json as { error?: unknown } | null)?.error ?? json ?? {}) as { code?: string; message?: string; details?: unknown };
      const details = err.details && typeof err.details === "object" && !Array.isArray(err.details) ? (err.details as Record<string, unknown>) : null;
      const ra = Number(res.headers.get("Retry-After"));
      throw new BranchingError(res.status, err.code ?? null, err.message ?? res.statusText, details, Number.isFinite(ra) && ra > 0 ? ra : null);
    }
    if (json === null) throw new BranchingError(res.status, "badResponse", "The server sent an empty answer.");
    return json as T;
  }

  // ---- worlds
  async listWorlds(): Promise<WorldSummary[]> {
    return (await this.call<{ worlds: WorldSummary[] }>("GET", "/worlds")).worlds;
  }
  world(worldId: string): Promise<WorldDetail> {
    return this.call("GET", `/worlds/${enc(worldId)}`);
  }

  // ---- history
  revisions(worldId: string, branchId: string, opts: { before?: number; limit?: number } = {}): Promise<RevisionPage> {
    const q = new URLSearchParams();
    if (opts.before !== undefined) q.set("before", String(opts.before));
    q.set("limit", String(opts.limit ?? 50));
    return this.call("GET", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions?${q}`);
  }
  revisionState(worldId: string, branchId: string, revision: number): Promise<StateSnapshot> {
    return this.call("GET", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions/${revision}`);
  }
  saves(worldId: string, branchId?: string): Promise<SavesList> {
    return this.call("GET", `/worlds/${enc(worldId)}/saves${branchId ? `?branchId=${enc(branchId)}` : ""}`);
  }
  async createSave(worldId: string, body: { label: string; note?: string; revision?: number; branchId?: string; thumbnail?: string }): Promise<SaveDto> {
    return (await this.call<{ save: SaveDto }>("POST", `/worlds/${enc(worldId)}/saves`, body)).save;
  }
  saveSnapshot(worldId: string, saveId: string): Promise<StateSnapshot & { save: SaveDto }> {
    return this.call("GET", `/worlds/${enc(worldId)}/saves/${enc(saveId)}/snapshot`);
  }
  uploadThumbnail(worldId: string, branchId: string, revision: number, png: { mime: "image/png" | "image/webp"; data: string }): Promise<{ hash: string; url: string }> {
    return this.call("POST", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions/${revision}/thumbnail`, png);
  }
  compare(worldId: string, branchId: string, from: number, to: number): Promise<CompareDto> {
    return this.call("GET", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/compare?from=${from}&to=${to}`);
  }
  restore(worldId: string, branchId: string, revision: number, operationId?: string): Promise<RestoreResult> {
    return this.call("POST", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions/${revision}/restore`, operationId ? { operationId } : {});
  }

  // ---- fork / import / lineage
  fork(worldId: string, body: { title?: string; saveId?: string; branchId?: string }): Promise<ForkResultDto> {
    return this.call("POST", `/worlds/${enc(worldId)}/fork`, body);
  }
  async importInto(worldId: string, body: { source: ImportSource; entityIds: string[]; target: { position: [number, number, number]; yawDeg?: number }; mode: "preview" | "apply"; branchId?: string }): Promise<ImportDto> {
    return (await this.call<{ import: ImportDto }>("POST", `/worlds/${enc(worldId)}/import`, body)).import;
  }
  async applyImport(worldId: string, importId: string): Promise<ImportDto> {
    return (await this.call<{ import: ImportDto }>("POST", `/worlds/${enc(worldId)}/imports/${enc(importId)}/apply`, {})).import;
  }
  async rejectImport(worldId: string, importId: string): Promise<ImportDto> {
    return (await this.call<{ import: ImportDto }>("POST", `/worlds/${enc(worldId)}/imports/${enc(importId)}/reject`, {})).import;
  }
  /** Per-entity import credits of a branch (observe). */
  async worldImports(worldId: string, branchId?: string): Promise<WorldImportsResponse> {
    return this.call("GET", `/worlds/${enc(worldId)}/imports${branchId ? `?branchId=${enc(branchId)}` : ""}`);
  }
  async revertImport(worldId: string, importId: string): Promise<ImportDto> {
    return (await this.call<{ import: ImportDto }>("POST", `/worlds/${enc(worldId)}/imports/${enc(importId)}/revert`, {})).import;
  }
  worldLineage(worldId: string): Promise<LineageResult> {
    return this.call("GET", `/worlds/${enc(worldId)}/lineage`);
  }
  releaseLineage(releaseId: string): Promise<LineageResult> {
    return this.call("GET", `/releases/${enc(releaseId)}/lineage`);
  }

  // ---- publish / releases / gallery
  /** Read-only (scrubbed) state of a published release (signed in; release visibility rules). */
  releaseState(releaseId: string): Promise<ReleaseStateResponse> {
    return this.call("GET", `/releases/${enc(releaseId)}/state`);
  }
  async publish(worldId: string, body: { title: string; description: string; visibility: "private" | "link" | "public"; remixAllowed: boolean; revision?: number; thumbnail?: string; branchId?: string }): Promise<PublishResult> {
    return this.call("POST", `/worlds/${enc(worldId)}/releases`, body);
  }
  async worldReleases(worldId: string): Promise<ReleaseDto[]> {
    return (await this.call<{ releases: ReleaseDto[] }>("GET", `/worlds/${enc(worldId)}/releases`)).releases;
  }
  async myReleases(): Promise<ReleaseDto[]> {
    return (await this.call<{ releases: ReleaseDto[] }>("GET", "/me/releases")).releases;
  }
  async release(releaseId: string): Promise<ReleaseDto> {
    return (await this.call<{ release: ReleaseDto }>("GET", `/releases/${enc(releaseId)}`)).release;
  }
  async unpublish(releaseId: string): Promise<ReleaseDto> {
    return (await this.call<{ release: ReleaseDto }>("POST", `/releases/${enc(releaseId)}/unpublish`, {})).release;
  }
  remix(releaseId: string, title?: string): Promise<ForkResultDto> {
    return this.call("POST", `/releases/${enc(releaseId)}/remix`, title ? { title } : {});
  }
  /** Public gallery; works signed out (no session needed). */
  gallery(cursor?: string | null, limit = 20): Promise<GalleryPageExt> {
    const q = new URLSearchParams({ limit: String(limit) });
    if (cursor) q.set("cursor", cursor);
    return this.call("GET", `/gallery?${q}`);
  }

  // ---- alternatives
  async alternativeSets(worldId: string, branchId?: string): Promise<AlternativeSetDto[]> {
    return (await this.call<{ sets: AlternativeSetDto[] }>("GET", `/worlds/${enc(worldId)}/alternatives${branchId ? `?branchId=${enc(branchId)}` : ""}`)).sets;
  }
  async alternativeSet(setId: string): Promise<AlternativeSetDto> {
    return (await this.call<{ set: AlternativeSetDto }>("GET", `/alternatives/${enc(setId)}`)).set;
  }
  alternativePreview(setId: string, index: number): Promise<AlternativePreview> {
    return this.call("GET", `/alternatives/${enc(setId)}/variants/${index}/preview`);
  }
  async chooseAlternative(setId: string, index: number): Promise<AlternativeSetDto> {
    return (await this.call<{ set: AlternativeSetDto }>("POST", `/alternatives/${enc(setId)}/choose`, { index })).set;
  }
  async discardAlternatives(setId: string): Promise<AlternativeSetDto> {
    return (await this.call<{ set: AlternativeSetDto }>("POST", `/alternatives/${enc(setId)}/discard`, {})).set;
  }
  /** Retry an agent job that stopped for the high-cost confirmation, now confirmed. */
  retryJobConfirmed(worldId: string, jobId: string): Promise<unknown> {
    return this.call("POST", `/worlds/${enc(worldId)}/jobs/${enc(jobId)}/retry`, { confirmHighCost: true });
  }

  /** Raw bytes of an alternatives asset (variant model or frozen base asset). */
  async alternativeAsset(url: string): Promise<ArrayBuffer | null> {
    try {
      const res = await this.fetchImpl(url, { credentials: "include" });
      return res.ok ? await res.arrayBuffer() : null;
    } catch {
      return null;
    }
  }

  // ---- release play
  async releaseRoomTicket(releaseId: string): Promise<ReturnType<typeof RoomTicketResponse.parse>> {
    const raw = await this.call<unknown>("POST", `/releases/${enc(releaseId)}/room-ticket`, {});
    const p = RoomTicketResponse.safeParse(raw);
    if (!p.success) throw new BranchingError(200, "badResponse", "The server sent a ticket this app can't read.");
    return p.data;
  }
}

export const branchingApi = new BranchingApi();

/**
 * An ApiClient that joins a release room instead of the world's draft room (the play page for
 * strangers). Everything else is delegated to `inner`.
 */
export function releaseApiClient(inner: ApiClient, releaseId: string, api: BranchingApi = branchingApi): ApiClient {
  const c = Object.create(inner) as ApiClient & { roomTicket: ApiClient["roomTicket"] };
  c.roomTicket = () => api.releaseRoomTicket(releaseId);
  releaseClients.set(c, releaseId);
  return c;
}

const releaseClients = new WeakMap<object, string>();

/** The release a client plays (release rooms are play-only: no history, fork or publish there). */
export function releaseIdOfClient(c: unknown): string | null {
  return c && typeof c === "object" ? (releaseClients.get(c) ?? null) : null;
}
