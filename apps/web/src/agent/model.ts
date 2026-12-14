/**
 * Pure job model for the agent UI: folds the server's real progress (job views, room `job.progress`
 * messages, SSE events) into what the cards show. Nothing here invents progress: every label comes
 * from a step label, a `work` / `waiting` event or the job status, and every label actually shown is
 * recorded (`shown`) so tests can compare it with the events API.
 */
import type { JobError, JobStatus, JobStep } from "@buildparty/protocol";
import type { JobUiState } from "../components/jobs";
import type { AgentEvent, Box, JobProvider, JobSummary, OwnJob, PublicJob } from "./types";
import { humanFailure } from "./failureCopy";

export interface JobModel {
  jobId: string;
  creatorId: string;
  mine: boolean;
  status: JobStatus;
  progress: number;
  /** Public, prompt-free label ("Building a castle"). */
  label: string;
  provider: JobProvider | null;
  steps: JobStep[];
  error: JobError | null;
  own: OwnJob | null;
  events: AgentEvent[];
  lastEventId: number;
  work: { stepId: string; label: string | null; fraction: number } | null;
  waiting: { stepId: string; label: string } | null;
  repairs: { stepId: string; code: string; action: string; reason: string }[];
  failedSteps: { stepId: string; code: string; message: string }[];
  focus: Box | null;
  focusIds: string[];
  preview: { reasons: string[]; affected: { id: string; name: string }[]; bounds: Box | null; ghostIds: string[] } | null;
  question: string | null;
  answered: boolean;
  reply: string | null;
  done: { revision: number | null; roots: string[]; notes: string[] } | null;
  conflict: Record<string, unknown> | null;
  /** The server's estimate when the plan stopped at the high-cost gate (`highCost` event). */
  highCost: { generations: number; estimatedUsd: number; [k: string]: unknown } | null;
  /** Alternatives the job started (held aside until the player picks one). */
  alternatives: { setId: string; count: number; status: "open" | "chosen" | "discarded" | "failed" } | null;
  stopping: boolean;
  /** Set when Retry ran this request again as a new job (that job's id). */
  retriedAs: string | null;
  createdAt: number;
  updatedAt: number;
  /** Labels this client displayed for the job (honesty audit). */
  shown: string[];
}

export const ACTIVE: readonly JobStatus[] = ["queued", "planning", "generating", "validating", "preview", "committing"];
export const RUNNING: readonly JobStatus[] = ["queued", "planning", "generating", "validating", "committing"];

export function emptyModel(jobId: string, creatorId: string, mine: boolean, now = Date.now()): JobModel {
  return {
    jobId,
    creatorId,
    mine,
    status: "queued",
    progress: 0,
    label: "Agent is thinking",
    provider: null,
    steps: [],
    error: null,
    own: null,
    events: [],
    lastEventId: 0,
    work: null,
    waiting: null,
    repairs: [],
    failedSteps: [],
    focus: null,
    focusIds: [],
    preview: null,
    question: null,
    answered: false,
    reply: null,
    done: null,
    conflict: null,
    highCost: null,
    alternatives: null,
    stopping: false,
    retriedAs: null,
    createdAt: now,
    updatedAt: now,
    shown: [],
  };
}

const boxOf = (v: unknown): Box | null => {
  const b = v as { min?: unknown; max?: unknown } | null;
  return b && Array.isArray(b.min) && Array.isArray(b.max) && b.min.length === 3 && b.max.length === 3 ? { min: b.min as number[], max: b.max as number[] } : null;
};

/** Merge a job view from the REST API (own or public). */
export function applyView(m: JobModel, v: PublicJob | OwnJob): JobModel {
  const own = "prompt" in v ? (v as OwnJob) : null;
  const next: JobModel = {
    ...m,
    creatorId: v.creatorId,
    status: v.status,
    progress: v.progress,
    label: v.label || m.label,
    provider: v.provider ?? m.provider,
    createdAt: v.timings?.createdAt ?? m.createdAt,
    updatedAt: Date.now(),
  };
  if (!own) return next;
  next.own = own;
  next.steps = own.steps ?? next.steps;
  next.error = own.error ?? null;
  if (own.plan?.reply) next.reply = own.plan.reply;
  if (own.clarification) {
    next.question = own.clarification.question;
    next.answered = own.clarification.answer !== null;
  }
  if (own.preview) next.preview = { reasons: next.preview?.reasons ?? [], affected: own.preview.affected, bounds: own.preview.bounds, ghostIds: own.preview.ghostIds };
  else if (own.status !== "preview") next.preview = null;
  if (own.result) next.done = { revision: own.result.revision, roots: own.result.roots, notes: own.result.notes };
  if (own.waitingOn === null && next.waiting && own.status !== "generating") next.waiting = null;
  if (own.status === "cancelled" || own.status === "applied" || own.status === "failed") next.stopping = false;
  return next;
}

/** Merge the private room message `job.progress`. */
export function applyProgress(m: JobModel, p: { status: JobStatus; progress: number; steps: JobStep[]; error?: JobError; operationIds?: string[] }): JobModel {
  const next = { ...m, status: p.status, progress: p.progress, steps: p.steps?.length || p.status === "queued" ? p.steps : m.steps, error: p.error ?? (p.status === "failed" ? m.error : null), updatedAt: Date.now() };
  if (p.status !== "preview") next.preview = p.status === "committing" ? m.preview : null;
  if (!ACTIVE.includes(p.status)) {
    next.stopping = false;
    next.waiting = null;
    next.work = null;
  }
  if (p.status === "queued") {
    // A retry starts over: old failures and outputs no longer describe the job.
    next.failedSteps = [];
    next.done = null;
    next.question = m.answered ? null : m.question;
  }
  return next;
}

/** Merge the shared summary (room state): status, progress and the public label only. */
export function applySummary(m: JobModel, s: JobSummary): JobModel {
  if (m.mine && m.own) return { ...m, label: s.label || m.label };
  return { ...m, status: (s.status as JobStatus) || m.status, progress: Number(s.progress) || 0, label: s.label || m.label, updatedAt: Date.now() };
}

/** Fold one progress event (SSE or replay). Duplicates (same positive id) are ignored. */
export function applyEvent(m: JobModel, e: AgentEvent): JobModel {
  if (e.id > 0 && e.id <= m.lastEventId) return m;
  const p = e.payload;
  const next: JobModel = { ...m, events: [...m.events, e].slice(-300), lastEventId: e.id > 0 ? e.id : m.lastEventId, updatedAt: Date.now() };
  const stepId = typeof p["stepId"] === "string" ? (p["stepId"] as string) : "";
  switch (e.kind) {
    case "status": {
      if (typeof p["status"] === "string") next.status = p["status"] as JobStatus;
      if (typeof p["progress"] === "number") next.progress = p["progress"] as number;
      if (Array.isArray(p["steps"])) next.steps = p["steps"] as JobStep[];
      if (p["error"] && typeof p["error"] === "object") next.error = p["error"] as JobError;
      else if (next.status !== "failed") next.error = null;
      if (!ACTIVE.includes(next.status)) {
        next.work = null;
        next.waiting = null;
        next.stopping = false;
      }
      if (next.status === "queued") next.failedSteps = [];
      break;
    }
    case "plan":
      if (typeof p["reply"] === "string") next.reply = p["reply"] as string;
      if (typeof p["provider"] === "string") next.provider = { name: p["provider"] as string, ...(typeof p["model"] === "string" ? { model: p["model"] as string } : {}) };
      break;
    case "work":
      next.work = { stepId, label: typeof p["label"] === "string" ? (p["label"] as string) : null, fraction: Number(p["fraction"]) || 0 };
      if (next.waiting?.stepId === stepId) next.waiting = null;
      break;
    case "waiting":
      next.waiting = { stepId, label: String(p["label"] ?? "Waiting") };
      break;
    case "step":
      if (p["status"] === "failed") next.failedSteps = [...m.failedSteps.filter((f) => f.stepId !== stepId), { stepId, code: String(p["code"] ?? ""), message: String(p["message"] ?? "") }];
      else if (p["status"] === "done") {
        next.failedSteps = m.failedSteps.filter((f) => f.stepId !== stepId);
        const check = p["check"] as { test?: string; reason?: string; metrics?: Record<string, unknown> } | null | undefined;
        const setId = check?.metrics?.["setId"];
        if (check?.test === "alternatives" && check.reason === "started" && typeof setId === "string" && !m.alternatives) next.alternatives = { setId, count: Number(check.metrics?.["requested"]) || 0, status: "open" };
      }
      if (next.work?.stepId === stepId) next.work = null;
      if (next.waiting?.stepId === stepId) next.waiting = null;
      break;
    case "repair":
      next.repairs = [...m.repairs, { stepId, code: String(p["code"] ?? ""), action: String(p["action"] ?? ""), reason: String(p["reason"] ?? "") }].slice(-20);
      break;
    case "focus": {
      const b = boxOf(p["bounds"]);
      if (b) next.focus = b;
      if (Array.isArray(p["entityIds"])) next.focusIds = [...new Set([...m.focusIds, ...(p["entityIds"] as string[])])].slice(-64);
      break;
    }
    case "preview":
      next.preview = { reasons: (p["reasons"] as string[]) ?? [], affected: (p["affected"] as { id: string; name: string }[]) ?? [], bounds: boxOf(p["bounds"]), ghostIds: (p["ghostIds"] as string[]) ?? [] };
      if (next.preview.bounds) next.focus = next.preview.bounds;
      break;
    case "clarification":
      next.question = String(p["question"] ?? "");
      next.answered = false;
      break;
    case "conflict":
      next.conflict = p;
      break;
    case "highCost": {
      const est = p["estimate"] as { generations?: unknown; estimatedUsd?: unknown } | undefined;
      if (est && typeof est === "object") next.highCost = { ...(est as Record<string, unknown>), generations: Number(est.generations) || 0, estimatedUsd: Number(est.estimatedUsd) || 0 };
      break;
    }
    case "done":
      next.done = { revision: typeof p["revision"] === "number" ? (p["revision"] as number) : null, roots: (p["roots"] as string[]) ?? [], notes: (p["notes"] as string[]) ?? [] };
      next.work = null;
      next.waiting = null;
      break;
    default:
      break;
  }
  return next;
}

/** Spec 4.8 presentation state. */
export function uiState(m: JobModel): JobUiState {
  if (m.status === "planning" && m.question && !m.answered) return "needs-input";
  if (m.status === "applied" && m.alternatives?.status === "open") return "pick";
  if (m.status === "applied" && m.steps.some((s) => s.status === "failed" || s.status === "skipped")) return "partial";
  return m.status;
}

/**
 * What the job is doing right now, in the server's words: a waiting label, the live `work` label of
 * the active step, the active step's own label, or the status word.
 */
export function currentLabel(m: JobModel): string {
  if (m.stopping) return "Stopping…";
  const st = uiState(m);
  if (st === "needs-input") return "Waiting for your answer";
  if (st === "pick") return "Pick one";
  if (m.waiting && ACTIVE.includes(m.status)) return m.waiting.label;
  const active = m.steps.find((s) => s.status === "active");
  if (m.work?.label && active && m.work.stepId === active.key) return m.work.label;
  if (active) return active.label;
  switch (m.status) {
    case "queued":
      return "Waiting to start";
    case "planning":
      return "Thinking";
    case "generating":
      return m.steps.length ? `${m.steps.filter((s) => s.status === "done").length} of ${m.steps.length} steps done` : "Building";
    case "validating":
      return "Checking it fits";
    case "preview":
      return "Ready to review";
    case "committing":
      return "Adding to the world";
    case "applied":
      return st === "partial" ? `Added ${m.steps.filter((s) => s.status === "done").length} of ${m.steps.length} pieces` : "Added";
    case "failed":
      return "Didn't finish";
    case "cancelled":
      return "Cancelled";
    case "conflict":
      return "Someone changed that place first";
  }
}

/** Where `currentLabel` came from: server text (step / work / waiting) or the fixed status vocabulary. */
export function labelSource(m: JobModel): "waiting" | "work" | "step" | "status" {
  if (m.stopping || uiState(m) === "needs-input" || uiState(m) === "pick") return "status";
  if (m.waiting && ACTIVE.includes(m.status)) return "waiting";
  const active = m.steps.find((s) => s.status === "active");
  if (m.work?.label && active && m.work.stepId === active.key) return "work";
  return active ? "step" : "status";
}

/** Short right-hand state for feed rows: "2 of 5" or "62%". */
export function shortState(m: JobModel): string {
  const st = uiState(m);
  if (RUNNING.includes(m.status) && st !== "needs-input") {
    if (m.steps.length > 1) return `${m.steps.filter((s) => s.status === "done").length} of ${m.steps.length}`;
    return `${Math.round(m.progress * 100)}%`;
  }
  return "";
}

/**
 * Plain failure sentence (spec 4.8 failure copy, review P0-01): known causes map to fixed copy and
 * the server's raw message (coordinates, entity ids) is never printed; codes stay in Behind the world.
 */
export function failureLine(m: JobModel): string | null {
  if (m.status !== "failed" || !m.error) return null;
  return humanFailure(m.error.code, m.error.message);
}

/** Badge kind and label for the job's provider (fixture vs model, local vs cloud). */
export function providerBadge(p: JobProvider | null): { kind: "fixture" | "local" | "cloud"; text: string; title: string } {
  if (!p) return { kind: "local", text: "Unknown", title: "Provider not reported yet" };
  const n = p.name.toLowerCase();
  if (n === "fixture") return { kind: "fixture", text: "Fixture", title: "A scripted, deterministic planner (not an AI model), used because no AI provider is set up." };
  if (n === "template") return { kind: "local", text: "Template", title: "A built-in plan template run on this server (no model call)." };
  if (["local", "ollama", "lmstudio", "llamacpp"].includes(n)) return { kind: "local", text: p.model ? `Local · ${p.model}` : "Local", title: `Made on this server with ${p.model ?? p.name}. Nothing was sent to a cloud service.` };
  return { kind: "cloud", text: p.model ? p.model : p.name, title: `Made with ${p.name}${p.model ? ` (${p.model})` : ""} in the cloud.` };
}

/** Record a label as shown (bounded, deduplicated in order). */
export function noteShown(m: JobModel, label: string): JobModel {
  if (!label || m.shown[m.shown.length - 1] === label || m.shown.includes(label)) return m;
  return { ...m, shown: [...m.shown, label].slice(-50) };
}

/** Group for the Progress tab (spec 3.6). */
export function progressGroup(m: JobModel): "Running" | "Waiting for review" | "Done" | "Didn't finish" {
  const st = uiState(m);
  if (st === "preview" || st === "needs-input" || st === "pick") return "Waiting for review";
  if (RUNNING.includes(m.status)) return "Running";
  if (m.status === "applied") return "Done";
  return "Didn't finish";
}
