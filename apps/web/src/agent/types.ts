/**
 * Client-side shapes of the agent job API (apps/server/src/orchestrator/routes.ts). The server owns
 * them; these mirror `publicJobView` / `ownJobView` loosely (extra fields are tolerated).
 */
import type { DisplacedAvatar, JobError, JobResultBounds, JobStatus, JobStep, SelectionContext } from "@buildparty/protocol";

export type Vec3 = [number, number, number];
export interface Box {
  min: number[];
  max: number[];
}

export interface JobProvider {
  name: string;
  model?: string;
}

/** What anyone in the world may see about a job (never the prompt). */
export interface PublicJob {
  jobId: string;
  creatorId: string;
  worldId: string;
  branchId: string;
  status: JobStatus;
  progress: number;
  label: string;
  provider: JobProvider;
  costCategory: string;
  operationIds: string[];
  appliedRevision: number | null;
  timings: { createdAt: number; startedAt?: number; endedAt?: number; statusAt: number };
  /** Applied, but its alternatives are still open (waiting for the creator's pick). Absent from older servers. */
  awaitingChoice?: boolean;
  /** Where the server resolved the build to go (first progress event onwards). Absent from older servers. */
  placement?: JobPlacement | null;
}

/** The server's resolved placement for a new build: ground position and the footprint it reserves. */
export interface JobPlacement {
  position: number[];
  bounds: Box | null;
}

export interface PlanStepView {
  id: string;
  tool: string;
  label: string;
  dependsOn: string[];
  waitFor: string | null;
}

/** The creator's own view of a job. */
export interface OwnJob extends PublicJob {
  prompt: string;
  selection: SelectionContext;
  baseRevision: number;
  steps: JobStep[];
  error: JobError | null;
  retryCount: number;
  maxRetries: number;
  fence: number;
  groupId: string | null;
  kind: string;
  waitingOn: string | null;
  plan: { reply: string; intent: string; costCategory: string; produces: string[]; successConditions: string[]; steps: PlanStepView[] } | null;
  /** `candidates`: what the server thinks the question could mean (numbered tags in the world). */
  clarification: { question: string; answer: string | null; candidates?: ClarifyCandidate[] } | null;
  /** The alternatives set the job started (`status`: the set's status, null when unknown). Absent from older servers. */
  alternatives?: { setId: string; status: string | null } | null;
  preview: { operationIds: string[]; ghostIds: string[]; rootIds: string[]; affected: { id: string; name: string }[]; bounds: Box | null } | null;
  /** `bounds`: solid parts only (null when none / older servers); `displaced`: avatars moved out of the build. */
  result: { roots: string[]; notes: string[]; summary: string; revision: number | null; firstVisibleMs: number | null; bounds?: JobResultBounds | null; displaced?: DisplacedAvatar[] } | null;
  planner: {
    /** `model` (planned by an AI model) or `template` (a built-in plan; see `fallbackReason`). */
    source: string;
    /** Why a template was used instead of the model (null / absent when it wasn't a fallback). */
    fallbackReason?: string | null;
    provider: string;
    model: string | null;
    latencyMs: number;
    firstTokenMs: number | null;
    toolRounds: number;
    toolCalls: number;
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; requests: number };
    fastPath: boolean;
    contextTokens: number;
    repairs: { stepId: string; code: string; action: string; reason: string; ms: number; target?: string; outcome?: "pending" | "succeeded" | "failed" | "skipped" }[];
  } | null;
  /** Reference image the job was given for model generation (absent / null when none). */
  referenceImage?: { hash: string; mime: string; width: number; height: number } | null;
  /** Job detail only (GET /jobs/:jobId): persisted work-step labels, so step history survives a refresh. */
  workLabels?: WorkLabel[];
}

export interface WorkLabel {
  stepId: string;
  label: string;
  at: string;
}

export interface ClarifyCandidate {
  id: string;
  label: string;
  position: [number, number, number];
}

export function isOwnJob(j: PublicJob | OwnJob): j is OwnJob {
  return typeof (j as OwnJob).prompt === "string";
}

/** One progress event (persisted ones have id > 0; transient `work` / `tool` events have id < 0). */
export interface AgentEvent {
  id: number;
  jobId: string;
  at: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface ThreadMessage {
  id: string;
  author: "user" | "agent" | "system";
  body: string;
  jobId: string | null;
  createdAt: string;
}

/** "Detailed 3D models" Settings switch info (null/absent = this server has no such option). */
export interface DetailedModelsInfo {
  available: boolean;
  /** Model name to show, e.g. "Tripo" (null when none is set up). */
  modelName: string | null;
  reason: "notSetUp" | "dailyCap" | "userCount" | null;
  /** One-line reason when unavailable ("Not set up on this server"). */
  message: string | null;
  etaSeconds: number | null;
}

export interface AgentUsage {
  provider: JobProvider;
  detailedModels?: DetailedModelsInfo | null;
  today: { jobsBilled: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number };
  quotas: Record<string, number>;
}

export interface SubmitRequest {
  jobId: string;
  branchId: string;
  baseRevision: number;
  prompt: string;
  selection: SelectionContext;
  preview?: boolean;
  costHint?: "free" | "cheap" | "standard" | "expensive";
  groupId?: string;
  /** Uploaded reference image for model generation (`sha256:<hex>`, from `uploadReferenceImage`). */
  referenceImage?: string;
  /** The player's "Detailed 3D models" switch; the server still checks sign-in and budgets. */
  detailedModels?: boolean;
}

/** `POST /api/worlds/:worldId/branches/:branchId/reference-images` answer. */
export interface ReferenceImage {
  hash: string;
  mime: string;
  bytes: number;
  width: number;
  height: number;
}

/** Shared, prompt-free summary from the room state (`jobs` map). */
export interface JobSummary {
  jobId: string;
  creatorId: string;
  status: string;
  progress: number;
  label: string;
}
