import { z } from "zod";
import { BranchId, EntityId, Id, JobId, OperationId, SchemaVersion, UserId, WorldId } from "./ids.js";
import { AABB, EpochMs, Quat, RevisionNumber, Vec2XZ, Vec3 } from "./primitives.js";

// ---------------------------------------------------------------------------------------------
// Frozen selection context
// ---------------------------------------------------------------------------------------------

export const Ray = z.strictObject({ origin: Vec3, direction: Vec3 });
export type Ray = z.infer<typeof Ray>;

/**
 * Everything the user was pointing at when they submitted a prompt. Captured once on submission and
 * immutable afterwards ("the castle" means the castle selected *then*, even if selection changes).
 */
export const SelectionContext = z.strictObject({
  /** Revision the context was captured against. */
  revision: RevisionNumber,
  capturedAt: EpochMs,
  camera: z.strictObject({ position: Vec3, rotation: Quat, fovDeg: z.number().min(10).max(150) }),
  /** Pointer ray from the camera, if any. */
  ray: Ray.nullable(),
  hit: z
    .strictObject({
      point: Vec3,
      normal: Vec3,
      kind: z.enum(["terrain", "entity", "water"]),
      entityId: EntityId.nullable(),
    })
    .nullable(),
  /** Selected entities with the versions the user saw. */
  selected: z.array(z.strictObject({ id: EntityId, version: z.number().int().min(1) })).max(256),
  /** Ground position explicitly marked by the user ("put it here"). */
  markedGround: Vec3.nullable(),
  /** Region painted on the ground. */
  paintedRegion: z.strictObject({ polygon: z.array(Vec2XZ).min(3).max(64), bounds: AABB }).nullable(),
  /** Selected logical group label, if a whole group was selected. */
  groupSelection: Id.nullable(),
  player: z.strictObject({ position: Vec3, facingYawDeg: z.number().min(-360).max(360) }).nullable(),
  /**
   * Optional (additive): other avatars the client could see when the prompt was submitted. The
   * server keeps new builds clear of them (and of `player`). Omitted by older clients.
   */
  otherAvatars: z.array(z.strictObject({ userId: UserId.optional(), position: Vec3 })).max(64).optional(),
});
export type SelectionContext = z.infer<typeof SelectionContext>;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Validate and deep-freeze a selection context (the frozen copy is what a job keeps). */
export function freezeSelection(input: unknown): Readonly<SelectionContext> {
  return deepFreeze(SelectionContext.parse(input));
}

// ---------------------------------------------------------------------------------------------
// Job state machine
// ---------------------------------------------------------------------------------------------

export const JOB_STATUSES = [
  "queued",
  "planning",
  "generating",
  "validating",
  "preview",
  "committing",
  "applied",
  "failed",
  "cancelled",
  "conflict",
] as const;
export const JobStatus = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatus>;

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = ["applied", "cancelled"];

export const JobStepStatus = z.enum(["pending", "active", "done", "failed", "skipped"]);
export const JobStep = z.strictObject({
  key: z.string().min(1).max(40),
  /** Concrete, user-facing label, e.g. "Placing 24 pine trees around the castle". */
  label: z.string().min(1).max(120),
  status: JobStepStatus,
  startedAt: EpochMs.optional(),
  endedAt: EpochMs.optional(),
});
export type JobStep = z.infer<typeof JobStep>;

export const CostCategory = z.enum(["free", "cheap", "standard", "expensive"]);
export type CostCategory = z.infer<typeof CostCategory>;

/**
 * Player-facing failure category (closed set; stable). `JobError.code` stays the precise machine
 * code (e.g. `placementOverlap`, `check_entranceUsable`); `category` groups codes for copy and UI.
 */
export const JOB_FAILURE_CATEGORIES = [
  "offIsland",
  "noRoom",
  "checkFailed",
  "needsInput",
  "notFound",
  "missingDependency",
  "needsConfirmation",
  "budget",
  "aiUnavailable",
  "timeout",
  "permission",
  "serverBusy",
  "nothingToUndo",
  "invalidRequest",
  "cancelled",
  "internal",
] as const;
export const JobFailureCategory = z.enum(JOB_FAILURE_CATEGORIES);
export type JobFailureCategory = z.infer<typeof JobFailureCategory>;

/** Technical detail of a failure (Behind the world / logs). May contain coordinates and entity ids. */
export const JobErrorDetails = z.strictObject({
  /** The raw tool / server message. */
  technical: z.string().max(1000),
  /** Plan step that failed, when one did. */
  stepId: z.string().max(40).optional(),
  /** Display names of the objects involved (e.g. what a build would overlap); no ids. */
  names: z.array(z.string().max(80)).max(8).optional(),
  /**
   * Cost estimate of a plan stopped by the high-cost gate (code `highCostConfirmationRequired`).
   * Same shape as the 402 response's `details.estimate` (`HighCostEstimate` in api.ts).
   */
  estimate: z
    .strictObject({
      costCategory: CostCategory,
      generations: z.number().int().min(0),
      estimatedUsd: z.number().min(0),
      thresholdUsd: z.number().min(0),
      thresholdGenerations: z.number().int().min(0),
      alternatives: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
});
export type JobErrorDetails = z.infer<typeof JobErrorDetails>;

/**
 * Job failure. `message` is one short player-facing sentence with no coordinates or entity ids
 * (set by servers that also send `category`); technical text goes in `details.technical`.
 * `category` and `details` are additive: older records carry only code / message / retryable.
 */
export const JobError = z.strictObject({
  code: z.string().min(1).max(60),
  message: z.string().max(500),
  retryable: z.boolean(),
  category: JobFailureCategory.optional(),
  details: JobErrorDetails.optional(),
});
export type JobError = z.infer<typeof JobError>;

/**
 * World-space bounds of what an applied job built or changed, for the client to frame the result
 * (`radius` = half the box diagonal; `center` = box centre).
 */
export const JobResultBounds = z.strictObject({ min: Vec3, max: Vec3, center: Vec3, radius: z.number().min(0) });
export type JobResultBounds = z.infer<typeof JobResultBounds>;

/**
 * An avatar that ended up inside the solid parts of a job's committed build, with a safe standing
 * position nearby for the room to move it to.
 */
export const DisplacedAvatar = z.strictObject({ userId: UserId, position: Vec3 });
export type DisplacedAvatar = z.infer<typeof DisplacedAvatar>;

/** Union of boxes as {@link JobResultBounds}, or null for none. */
export function jobResultBounds(boxes: ReadonlyArray<{ min: readonly number[]; max: readonly number[] }>): JobResultBounds | null {
  if (boxes.length === 0) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, b.min[i]!);
      max[i] = Math.max(max[i]!, b.max[i]!);
    }
  }
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return null;
  const r = (n: number) => Math.round(n * 100) / 100;
  const center: [number, number, number] = [r((min[0] + max[0]) / 2), r((min[1] + max[1]) / 2), r((min[2] + max[2]) / 2)];
  const radius = r(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { min: [r(min[0]), r(min[1]), r(min[2])], max: [r(max[0]), r(max[1]), r(max[2])], center, radius };
}

export const JobRecord = z.strictObject({
  schemaVersion: SchemaVersion,
  jobId: JobId,
  creatorId: UserId,
  worldId: WorldId,
  branchId: BranchId,
  baseRevision: RevisionNumber,
  prompt: z.string().min(1).max(2000),
  selection: SelectionContext,
  provider: z.strictObject({ name: z.string().min(1).max(40), model: z.string().max(80).optional() }),
  status: JobStatus,
  steps: z.array(JobStep).max(32),
  /** 0..1 overall progress estimate. */
  progress: z.number().min(0).max(1),
  retryCount: z.number().int().min(0),
  maxRetries: z.number().int().min(0).max(10),
  timings: z.strictObject({
    createdAt: EpochMs,
    startedAt: EpochMs.optional(),
    endedAt: EpochMs.optional(),
    /** When the current status was entered. */
    statusAt: EpochMs,
  }),
  costCategory: CostCategory,
  /**
   * Fencing token. Bumped on cancel and retry; worker events must carry the current value or they
   * are rejected as stale, so a cancelled/superseded worker can never commit.
   */
  fence: z.number().int().min(0),
  error: JobError.optional(),
  /** Operations a preview or commit produced. */
  operationIds: z.array(OperationId),
  /** Revision the job's changes were applied at. */
  appliedRevision: RevisionNumber.optional(),
  cancelReason: z.string().max(200).optional(),
});
export type JobRecord = z.infer<typeof JobRecord>;

export const JobEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("start"), fence: z.number().int() }),
  z.strictObject({ type: z.literal("planned"), fence: z.number().int(), steps: z.array(JobStep).max(32) }),
  z.strictObject({ type: z.literal("generated"), fence: z.number().int() }),
  /** Validation finished: go to preview (user confirms) or straight to committing. */
  z.strictObject({ type: z.literal("validated"), fence: z.number().int(), preview: z.boolean(), operationIds: z.array(OperationId).optional() }),
  z.strictObject({ type: z.literal("accept") }),
  z.strictObject({ type: z.literal("committed"), fence: z.number().int(), revision: RevisionNumber, operationIds: z.array(OperationId) }),
  z.strictObject({ type: z.literal("conflict"), fence: z.number().int() }),
  /** Retry the job from a conflict (rebased on the latest revision) or a retryable failure. */
  z.strictObject({ type: z.literal("retry"), baseRevision: RevisionNumber.optional() }),
  z.strictObject({ type: z.literal("fail"), fence: z.number().int().optional(), error: JobError }),
  z.strictObject({ type: z.literal("cancel"), reason: z.string().max(200).optional() }),
  /** Step progress; never changes status. */
  z.strictObject({ type: z.literal("progress"), fence: z.number().int(), step: z.string().max(40), stepStatus: JobStepStatus, progress: z.number().min(0).max(1).optional() }),
]);
export type JobEvent = z.infer<typeof JobEvent>;
export type JobEventType = JobEvent["type"];

/** Legal status transitions per event. `progress` is allowed in every active status and keeps it. */
export const JOB_TRANSITIONS: Readonly<Partial<Record<JobStatus, Partial<Record<JobEventType, JobStatus>>>>> = {
  queued: { start: "planning", cancel: "cancelled", fail: "failed" },
  planning: { planned: "generating", cancel: "cancelled", fail: "failed" },
  generating: { generated: "validating", cancel: "cancelled", fail: "failed" },
  validating: { cancel: "cancelled", fail: "failed", conflict: "conflict" },
  preview: { accept: "committing", cancel: "cancelled", fail: "failed", conflict: "conflict" },
  committing: { committed: "applied", conflict: "conflict", fail: "failed" },
  conflict: { retry: "queued", cancel: "cancelled" },
  failed: { retry: "queued", cancel: "cancelled" },
};

const ACTIVE_FOR_PROGRESS: readonly JobStatus[] = ["planning", "generating", "validating", "committing"];

export type TransitionResult =
  | { ok: true; job: JobRecord }
  | { ok: false; error: { code: "illegalTransition"; from: JobStatus; event: JobEventType } }
  | { ok: false; error: { code: "staleFence"; expected: number; actual: number } }
  | { ok: false; error: { code: "retryLimit"; retryCount: number; maxRetries: number } }
  | { ok: false; error: { code: "notRetryable" } };

/** Target status of an event from a status, or null if illegal (ignores fences/retry limits). */
export function nextJobStatus(from: JobStatus, event: JobEvent): JobStatus | null {
  if (event.type === "progress") return ACTIVE_FOR_PROGRESS.includes(from) ? from : null;
  if (event.type === "validated") return from === "validating" ? (event.preview ? "preview" : "committing") : null;
  return JOB_TRANSITIONS[from]?.[event.type] ?? null;
}

/**
 * Pure job reducer. Rejects illegal transitions, stale fence tokens and retries beyond `maxRetries`.
 * `now` is epoch ms supplied by the caller. The selection context is carried over untouched.
 */
export function transition(job: JobRecord, event: JobEvent, now: number): TransitionResult {
  if ("fence" in event && event.fence !== undefined && event.fence !== job.fence) {
    return { ok: false, error: { code: "staleFence", expected: job.fence, actual: event.fence } };
  }
  const to = nextJobStatus(job.status, event);
  if (to === null) return { ok: false, error: { code: "illegalTransition", from: job.status, event: event.type } };

  let next: JobRecord = { ...job, status: to, timings: to === job.status ? job.timings : { ...job.timings, statusAt: now } };
  switch (event.type) {
    case "start":
      next = { ...next, timings: { ...next.timings, startedAt: now } };
      break;
    case "planned":
      next = { ...next, steps: event.steps };
      break;
    case "validated":
      if (event.operationIds) next = { ...next, operationIds: event.operationIds };
      break;
    case "committed":
      next = { ...next, operationIds: event.operationIds, appliedRevision: event.revision, progress: 1 };
      break;
    case "fail":
      next = { ...next, error: event.error };
      break;
    case "retry": {
      if (job.status === "failed" && job.error && !job.error.retryable) return { ok: false, error: { code: "notRetryable" } };
      if (job.retryCount >= job.maxRetries) {
        return { ok: false, error: { code: "retryLimit", retryCount: job.retryCount, maxRetries: job.maxRetries } };
      }
      const { error: _error, ...rest } = next;
      const { endedAt: _endedAt, ...timings } = rest.timings;
      next = {
        ...rest,
        timings,
        retryCount: job.retryCount + 1,
        fence: job.fence + 1,
        progress: 0,
        steps: [],
        operationIds: [],
        baseRevision: event.baseRevision ?? job.baseRevision,
      };
      break;
    }
    case "cancel":
      next = { ...next, fence: job.fence + 1, ...(event.reason !== undefined ? { cancelReason: event.reason } : {}) };
      break;
    case "progress":
      next = {
        ...next,
        steps: next.steps.map((s) =>
          s.key === event.step
            ? {
                ...s,
                status: event.stepStatus,
                ...(event.stepStatus === "active" && s.startedAt === undefined ? { startedAt: now } : {}),
                ...(event.stepStatus === "done" || event.stepStatus === "failed" || event.stepStatus === "skipped" ? { endedAt: now } : {}),
              }
            : s,
        ),
        ...(event.progress !== undefined ? { progress: event.progress } : {}),
      };
      break;
    default:
      break;
  }
  if (to === "applied" || to === "cancelled" || to === "failed") {
    next = { ...next, timings: { ...next.timings, endedAt: now } };
  }
  return { ok: true, job: next };
}

export interface CreateJobInput {
  jobId: string;
  creatorId: string;
  worldId: string;
  branchId: string;
  baseRevision: number;
  prompt: string;
  selection: SelectionContext;
  provider: { name: string; model?: string };
  costCategory: CostCategory;
  maxRetries?: number;
  now: number;
}

/** New queued job with a deep-frozen copy of the selection context. */
export function createJobRecord(input: CreateJobInput): JobRecord {
  return {
    schemaVersion: 1,
    jobId: input.jobId,
    creatorId: input.creatorId,
    worldId: input.worldId,
    branchId: input.branchId,
    baseRevision: input.baseRevision,
    prompt: input.prompt,
    selection: freezeSelection(input.selection),
    provider: input.provider,
    status: "queued",
    steps: [],
    progress: 0,
    retryCount: 0,
    maxRetries: input.maxRetries ?? 2,
    timings: { createdAt: input.now, statusAt: input.now },
    costCategory: input.costCategory,
    fence: 0,
    operationIds: [],
  };
}

export function isJobTerminal(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.includes(status);
}
