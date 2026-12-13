/**
 * Client-side shapes of the agent job API (apps/server/src/orchestrator/routes.ts). The server owns
 * them; these mirror `publicJobView` / `ownJobView` loosely (extra fields are tolerated).
 */
import type { JobError, JobStatus, JobStep, SelectionContext } from "@buildparty/protocol";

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
  clarification: { question: string; answer: string | null } | null;
  preview: { operationIds: string[]; ghostIds: string[]; rootIds: string[]; affected: { id: string; name: string }[]; bounds: Box | null } | null;
  result: { roots: string[]; notes: string[]; summary: string; revision: number | null; firstVisibleMs: number | null } | null;
  planner: {
    source: string;
    provider: string;
    model: string | null;
    latencyMs: number;
    firstTokenMs: number | null;
    toolRounds: number;
    toolCalls: number;
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; requests: number };
    fastPath: boolean;
    contextTokens: number;
    repairs: { stepId: string; code: string; action: string; reason: string; ms: number }[];
  } | null;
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

export interface AgentUsage {
  provider: JobProvider;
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
}

/** Shared, prompt-free summary from the room state (`jobs` map). */
export interface JobSummary {
  jobId: string;
  creatorId: string;
  status: string;
  progress: number;
  label: string;
}
