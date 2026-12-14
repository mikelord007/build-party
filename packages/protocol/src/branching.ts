/**
 * Branching, saves, forks, imports, alternatives and publishing: REST DTOs (additive).
 *
 * Request bodies are strict zod schemas (the server parses them); responses are documented as
 * TypeScript interfaces. Ids follow {@link Id}; hashes are `sha256:<64 hex>`.
 */
import { z } from "zod";
import { BranchId, ContentHash, EntityId, Id, ReleaseId, WorldId } from "./ids.js";
import { RevisionNumber, Vec3 } from "./primitives.js";
import type { CoverLook } from "./cover.js";

const Title = z.string().trim().min(1).max(80);
const Label = z.string().trim().min(1).max(80);

// ---------------------------------------------------------------------------------------------
// Named saves
// ---------------------------------------------------------------------------------------------

/** `POST /api/worlds/:worldId/saves` */
export const CreateSaveBody = z.strictObject({
  branchId: BranchId.optional(),
  /** Defaults to the committed head (pinned after the branch writer is drained). */
  revision: RevisionNumber.optional(),
  label: Label,
  note: z.string().max(500).optional(),
  /** Thumbnail already uploaded for that revision (see the thumbnail route); optional. */
  thumbnail: ContentHash.optional(),
});
export type CreateSaveBody = z.infer<typeof CreateSaveBody>;

export interface SaveDto {
  saveId: string;
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  manifestHash: string;
  label: string;
  note: string | null;
  kind: "named_save" | "checkpoint";
  author: { userId: string; displayName: string } | null;
  thumbnail: { hash: string; url: string } | null;
  provider: "local" | "archil";
  createdAt: string;
  /** Provider checkpoint timings (ms). */
  timings: { totalMs: number; steps: { step: string; ms: number; ok: boolean }[] } | null;
}

/** `POST /api/worlds/:worldId/branches/:branchId/revisions/:revision/thumbnail` (JSON, base64 PNG/WebP <= 256 KiB). */
export const ThumbnailUploadBody = z.strictObject({
  mime: z.enum(["image/png", "image/webp"]),
  /** Base64 of the image bytes. */
  data: z.string().min(16).max(360_000),
});

// ---------------------------------------------------------------------------------------------
// Fork
// ---------------------------------------------------------------------------------------------

/** `POST /api/worlds/:worldId/fork` */
export const ForkWorldBody = z.strictObject({
  /** Fork this named save; omitted = auto-save the current head first. */
  saveId: Id.optional(),
  branchId: BranchId.optional(),
  title: Title.optional(),
});
export type ForkWorldBody = z.infer<typeof ForkWorldBody>;

export interface LineageSourceDto {
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  checkpointId: string | null;
  releaseId: string | null;
}

export interface ForkResultDto {
  worldId: string;
  branchId: string;
  revision: number;
  revisionId: string;
  manifestHash: string;
  kind: "fork" | "remix";
  storage: { provider: "local" | "archil"; mode: "branch" | "copy"; branch: string | null };
  source: LineageSourceDto;
  timings: Record<string, number>;
}

// ---------------------------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------------------------

export interface CompareDto {
  from: { revision: number; revisionId: string };
  to: { revision: number; revisionId: string };
  entities: {
    added: { id: string; name: string; type: string }[];
    removed: { id: string; name: string; type: string }[];
    changed: { id: string; name: string; type: string; groups: string[] }[];
    counts: { added: number; removed: number; changed: number; unchanged: number };
  };
  terrain: { descriptorChanged: boolean; editsFrom: number; editsTo: number; heightsChanged: boolean };
  environment: { changed: boolean; fields: string[] };
  rules: { changed: boolean; fields: string[] };
}

// ---------------------------------------------------------------------------------------------
// Import ("Bring to my world")
// ---------------------------------------------------------------------------------------------

export const ImportSource = z.union([
  z.strictObject({ worldId: WorldId, branchId: BranchId.optional(), revision: RevisionNumber }),
  z.strictObject({ releaseId: ReleaseId }),
]);

/** `POST /api/worlds/:worldId/import` */
export const ImportBody = z
  .strictObject({
    source: ImportSource,
    entityIds: z.array(EntityId).min(1).max(64).optional(),
    region: z.strictObject({ min: Vec3, max: Vec3 }).optional(),
    branchId: BranchId.optional(),
    /** Where to put the selection (its root centre); y is ignored: ground snap. */
    target: z.strictObject({ position: Vec3, yawDeg: z.number().min(-360).max(360).optional() }),
    /** `preview`: compute + hold; `apply`: commit one undoable proposal now. */
    mode: z.enum(["preview", "apply"]).default("apply"),
  })
  .refine((b) => (b.entityIds ? 1 : 0) + (b.region ? 1 : 0) === 1, "give exactly one of entityIds or region");
export type ImportBody = z.infer<typeof ImportBody>;

export interface ImportDto {
  importId: string;
  status: "preview" | "applied" | "rejected" | "reverted" | "failed";
  worldId: string;
  branchId: string;
  source: LineageSourceDto & { creatorName: string | null; title: string };
  rootIds: string[];
  entityIds: string[];
  idMap: Record<string, string>;
  blobs: { hash: string; kind: string; copied: boolean }[];
  placement: { position: [number, number, number]; yawDeg: number; groundY: number; clear: boolean; overlaps: string[] };
  budgets: { entities: number; bytes: number; maxEntities: number; maxBytes: number };
  appliedRevision: number | null;
  operationId: string | null;
  /** The selected objects as they will appear (for a client preview). */
  preview: unknown[];
  createdAt: string;
}

// ---------------------------------------------------------------------------------------------
// Alternatives
// ---------------------------------------------------------------------------------------------

/** `POST /api/worlds/:worldId/alternatives` */
export const AlternativesBody = z.strictObject({
  branchId: BranchId.optional(),
  /** Recipe kind (e.g. `castle`). */
  kind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  count: z.number().int().min(2).max(4).default(3),
  /** Per-variant style (castle: classic | gothic | japanese | floating-fantasy). */
  styles: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)).max(4).optional(),
  params: z.record(z.string().max(32), z.union([z.string().max(64), z.number(), z.boolean()])).optional(),
  target: z.strictObject({ position: Vec3, yawDeg: z.number().min(-360).max(360).optional() }),
  /** Required: alternatives are a high-cost request (N parallel generations). */
  confirmHighCost: z.literal(true),
});
export type AlternativesBody = z.infer<typeof AlternativesBody>;

export interface AlternativeVariantDto {
  index: number;
  label: string;
  style: string | null;
  status: "pending" | "running" | "ready" | "failed";
  workerJobId: string;
  outputDir: string;
  seed: number;
  rootId: string | null;
  recipe: { kind: string; params: Record<string, unknown>; hash: string | null };
  modelHash: string | null;
  entitiesHash: string | null;
  thumbnail: { hash: string; url: string } | null;
  stats: { entities: number; triangles: number; glbBytes: number } | null;
  sandbox: { provider: "local" | "archil"; id: string | null; forkMs: number | null } | null;
  ms: number | null;
  error: string | null;
}

export interface AlternativeSetDto {
  setId: string;
  worldId: string;
  branchId: string;
  kind: string;
  status: "running" | "ready" | "failed" | "chosen" | "discarded";
  baseRevision: number;
  target: { position: [number, number, number]; yawDeg: number };
  provider: "local" | "archil";
  /** `archil`: sandbox.fork() from a clean template; `local`: parallel local runners. */
  fanout: { mode: "archil-fork" | "local-parallel"; templateId: string | null; sandboxes: number; totalMs: number | null; timings: Record<string, number> };
  variants: AlternativeVariantDto[];
  chosen: { index: number; revision: number; operationId: string } | null;
  createdAt: string;
}

export const ChooseAlternativeBody = z.strictObject({ index: z.number().int().min(0).max(3) });

// ---------------------------------------------------------------------------------------------
// Publishing, gallery, remix, lineage
// ---------------------------------------------------------------------------------------------

/** `POST /api/worlds/:worldId/releases` (owner only). */
export const PublishBody = z.strictObject({
  branchId: BranchId.optional(),
  revision: RevisionNumber.optional(),
  title: Title,
  description: z.string().max(500).default(""),
  visibility: z.enum(["private", "link", "public"]),
  remixAllowed: z.boolean().default(false),
  /** Preview image hash of this world (uploaded thumbnail / save thumbnail). */
  thumbnail: ContentHash.optional(),
});
export type PublishBody = z.infer<typeof PublishBody>;

export interface ReleaseDto {
  releaseId: string;
  worldId: string;
  revision: number;
  title: string;
  description: string;
  visibility: "private" | "link" | "public";
  remixAllowed: boolean;
  creatorName: string;
  thumbnail: { hash: string; url: string } | null;
  playCount: number;
  currentPlayers: number;
  remixCount: number;
  publishedAt: string;
  unpublishedAt: string | null;
  /** Lineage of the source world (null for an origin world). */
  /** `worldId` is null unless the caller can open the source world. */
  remixedFrom: { releaseId: string | null; worldId: string | null; title: string } | null;
  manifestHash: string;
  files: number;
  bytes: number;
  /** Additive: how the released world looks, for designed fallback cover art (null when not computed). */
  look?: CoverLook | null;
}

export interface GalleryCardDto {
  releaseId: string;
  title: string;
  creatorName: string;
  thumbnail: { hash: string; url: string } | null;
  /** Additive: how the released world looks, for designed fallback cover art (null when not computed). */
  look?: CoverLook | null;
  playCount: number;
  currentPlayers: number;
  remixAllowed: boolean;
  publishedAt: string;
  play: { ticketUrl: string };
}

export interface GalleryPage {
  cards: GalleryCardDto[];
  nextCursor: string | null;
}

/** `POST /api/releases/:releaseId/remix` */
export const RemixBody = z.strictObject({ title: Title.optional() });

export interface LineageNodeDto {
  /** `null` for a redacted node (private, no access). */
  worldId: string | null;
  title: string;
  redacted: boolean;
  kind: "origin" | "fork" | "remix";
  /** Exact version this node was derived from (on its parent). */
  from: { revision: number; revisionId: string | null; releaseId: string | null; checkpointId: string | null } | null;
  releases: { releaseId: string; revision: number; title: string }[];
  creatorName: string | null;
  current: boolean;
  children: LineageNodeDto[];
}
