/**
 * Job directory contract.
 *
 *   <jobDir>/job-input.json    JobInput (written by the orchestrator; Zod-validated here)
 *   <jobDir>/in/...            optional input files (e.g. a provider GLB for optimiseModel)
 *   <jobDir>/out/...           outputs written by the tool (atomic temp + rename)
 *   <jobDir>/state.json        completed, verified steps (resume after a crash / replacement worker)
 *   <jobDir>/cancel            cancellation sentinel (checked between steps)
 *   <jobDir>/job-output.json   WorkerJobOutput, written atomically LAST (the commit point)
 *
 * `WorkerJobOutput` is a strict superset of `@buildparty/archil`'s `JobOutputManifest`; pass
 * `toImportManifest(output)` to `importJobOutputs`.
 */
import { ContentHash, Id, LimitsOverride } from "@buildparty/protocol";
import { z } from "zod";
import { WORKER_ERROR_CODES } from "./errors.js";

export const JOB_INPUT_NAME = "job-input.json";
export const JOB_OUTPUT_NAME = "job-output.json";
export const STATE_NAME = "state.json";
export const CANCEL_NAME = "cancel";
export const OUT_DIR = "out";
export const IN_DIR = "in";
export const JOB_SCHEMA_VERSION = 1 as const;

/** Blob kinds understood by the world disk (`@buildparty/archil` BLOB_KIND_NAMES). */
export const OUTPUT_KINDS = ["object", "terrain", "model", "texture", "audio", "animation", "behaviour", "recipe", "preview", "collision"] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

/** Same rule as the archil handoff: relative, `[A-Za-z0-9._-]` segments, no `.`/`..`. */
export const SAFE_REL_PATH_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
export const RelPath = z
  .string()
  .min(1)
  .max(256)
  .regex(SAFE_REL_PATH_RE, "path must be relative with [A-Za-z0-9._-] segments")
  .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), "path may not contain '.' or '..' segments");

/** A path inside the job directory's `in/` (inputs) or `out/` (outputs of an earlier step). */
export const JobFilePath = RelPath.refine((p) => p.startsWith(`${IN_DIR}/`) || p.startsWith(`${OUT_DIR}/`), "job file paths must start with in/ or out/");

const SAFE_SEG = "[A-Za-z0-9._@-]+";
const MOUNT_RE = new RegExp(`^(?:/${SAFE_SEG}(?:/${SAFE_SEG})*|[A-Za-z]:[\\\\/]${SAFE_SEG}(?:[\\\\/]${SAFE_SEG})*|${SAFE_SEG}(?:/${SAFE_SEG})*)$`);
export const MountPath = z
  .string()
  .min(1)
  .max(256)
  .regex(MOUNT_RE, "mount must be an absolute or relative path of [A-Za-z0-9._@-] segments")
  .refine((p) => p.split(/[\\/]/).every((s) => s !== "." && s !== ".."), "mount may not contain '.' or '..' segments");

export const WorldRef = z.strictObject({
  /** Read-only world disk mount (`/world` in Archil sandboxes) or a directory holding the same layout. */
  mount: MountPath,
  revisionId: Id,
  /** sha256 of `revisions/<revisionId>/manifest.json`: the pinned revision (verified before use). */
  manifestHash: ContentHash,
});
export type WorldRef = z.infer<typeof WorldRef>;

export const WorkerLimits = z.strictObject({
  /** Wall-clock budget for the whole job (checked at every cancellation checkpoint). */
  maxWallMs: z.number().int().min(1000).max(3_600_000).default(300_000),
  /** Total bytes of files under out/. */
  maxOutputBytes: z.number().int().min(1024).max(512 * 1024 * 1024).default(64 * 1024 * 1024),
  maxOutputFiles: z.number().int().min(1).max(1000).default(200),
  /** Largest single input file (in/... or world blob) the worker will read. */
  maxInputBytes: z.number().int().min(1024).max(256 * 1024 * 1024).default(64 * 1024 * 1024),
  /** Progress lines on stdout (JSON Lines). */
  maxProgressLines: z.number().int().min(0).max(10_000).default(400),
  /** Protocol budget overrides (triangles per asset, instances per batch, texture size, ...). */
  protocol: LimitsOverride.optional(),
});
export type WorkerLimits = z.output<typeof WorkerLimits>;
export type WorkerLimitsInput = z.input<typeof WorkerLimits>;

export const JobInput = z.strictObject({
  schemaVersion: z.literal(JOB_SCHEMA_VERSION),
  jobId: Id,
  tool: z.string().min(1).max(40),
  toolVersion: z.number().int().min(1),
  /** Validated by the tool's own args schema. */
  args: z.unknown(),
  /** Unsigned 32-bit seed: every random choice derives from it (reruns are byte-identical). */
  seed: z.number().int().min(0).max(0xffffffff),
  limits: WorkerLimits.default(() => WorkerLimits.parse({})),
  worldRef: WorldRef.optional(),
});
export type JobInput = z.output<typeof JobInput>;
export type JobInputInit = z.input<typeof JobInput>;

export const JobOutputFile = z.strictObject({
  path: RelPath,
  sha256: ContentHash,
  bytes: z.number().int().min(1),
  kind: z.enum(OUTPUT_KINDS),
  mime: z.string().min(1).max(100).optional(),
  dependsOn: z.array(ContentHash).max(256).default([]),
});
export type JobOutputFile = z.infer<typeof JobOutputFile>;

export const JobErrorReport = z.strictObject({
  code: z.enum(WORKER_ERROR_CODES),
  class: z.enum(["invalidInput", "budgetExceeded", "toolFailure", "cancelled"]),
  message: z.string().max(500),
  retryable: z.boolean(),
  hint: z.string().max(300).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type JobErrorReport = z.infer<typeof JobErrorReport>;

export const StepTiming = z.strictObject({ key: z.string().max(60), ms: z.number().min(0), resumed: z.boolean() });

/** `job-output.json`: archil `JobOutputManifest` fields + the worker's typed result. */
export const WorkerJobOutput = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("job-output"),
  jobId: Id,
  files: z.array(JobOutputFile).max(10_000),
  status: z.enum(["ok", "failed", "cancelled"]),
  exitCode: z.number().int().min(0).max(255),
  tool: z.string().max(40),
  toolVersion: z.number().int().min(0),
  result: z.unknown().optional(),
  error: JobErrorReport.optional(),
  worker: z.strictObject({
    version: z.string().max(40),
    /** sha256 of the executing runner file (the bundle hash when run from the bundle). */
    runnerSha256: ContentHash.nullable(),
    node: z.string().max(40),
    platform: z.string().max(40),
    blender: z.string().max(80).nullable(),
  }),
  inputSha256: ContentHash.nullable(),
  resumedSteps: z.array(z.string().max(60)).max(64),
  timings: z.strictObject({ totalMs: z.number().min(0), steps: z.array(StepTiming).max(64) }),
});
export type WorkerJobOutput = z.infer<typeof WorkerJobOutput>;

/** The subset `@buildparty/archil` `importJobOutputs` / `JobOutputManifest` accepts (strict schema). */
export interface ImportManifest {
  schemaVersion: 1;
  kind: "job-output";
  jobId: string;
  files: JobOutputFile[];
}

export function toImportManifest(o: Pick<WorkerJobOutput, "jobId" | "files">): ImportManifest {
  return { schemaVersion: 1, kind: "job-output", jobId: o.jobId, files: o.files.map((f) => ({ ...f, dependsOn: [...f.dependsOn] })) };
}

/** JSON Lines emitted on stdout. */
export type ProgressLine =
  | { t: "progress"; label: string; done: number; total: number }
  | { t: "step"; key: string; label: string; status: "start" | "done" | "resumed" }
  | { t: "result"; status: "ok" | "failed" | "cancelled"; exitCode: number; code?: string };
