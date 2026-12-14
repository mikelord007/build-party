/**
 * Pure job model for the agent UI: folds the server's real progress (job views, room `job.progress`
 * messages, SSE events) into what the cards show. Nothing here invents progress: every label comes
 * from a step label, a `work` / `waiting` event or the job status, and every label actually shown is
 * recorded (`shown`) so tests can compare it with the events API.
 */
import type { JobError, JobResultBounds, JobStatus, JobStep } from "@buildparty/protocol";
import type { JobUiState } from "../components/jobs";
import type { AgentEvent, Box, JobProvider, JobSummary, OwnJob, PublicJob, WorkLabel } from "./types";
import { describeFailure, type FailureView } from "./failureCopy";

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
  /** Repair turns; `outcome` (pending / succeeded / failed / skipped) follows `repairOutcome` events. */
  repairs: Repair[];
  failedSteps: { stepId: string; code: string; message: string }[];
  /**
   * Checks that passed for this job's own changes while the world as a whole still fails them
   * (`check.metrics.unchangedByThisJob`: someone else's content blocks a castle approach). The
   * step is done; the card says the problem is not this job's doing, in the server's note.
   */
  scopedChecks: { stepId: string; note: string | null }[];
  focus: Box | null;
  /** The server's resolved placement footprint (`placement.bounds`, or a box around `placement.position`). */
  placement: Box | null;
  focusIds: string[];
  preview: { reasons: string[]; affected: { id: string; name: string }[]; bounds: Box | null; ghostIds: string[] } | null;
  question: string | null;
  /** The server's candidates for the open question (null: none sent; the UI may guess). */
  candidates: Candidate[] | null;
  /** Work labels per step, in order (from `work` events and the job detail's `workLabels`). */
  workLog: WorkLabel[];
  answered: boolean;
  reply: string | null;
  /**
   * The applied result: `bounds` frames "Show me" (solid parts only; null from older servers),
   * `displaced` lists avatars the room moved out of the build.
   */
  done: { revision: number | null; roots: string[]; notes: string[]; bounds: JobResultBounds | null; displaced: { userId: string; position: number[] }[] } | null;
  /** The build applied but its alternatives are still open: waiting for the player's pick (server flag). */
  awaitingChoice: boolean;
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

/** What a job whose alternatives are still open says (it is not "Added" until one is picked). */
export const PICK_LABEL = "Waiting for your pick";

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
    scopedChecks: [],
    focus: null,
    placement: null,
    focusIds: [],
    preview: null,
    question: null,
    candidates: null,
    workLog: [],
    answered: false,
    reply: null,
    done: null,
    conflict: null,
    awaitingChoice: false,
    highCost: null,
    alternatives: null,
    stopping: false,
    retriedAs: null,
    createdAt: now,
    updatedAt: now,
    shown: [],
  };
}

export interface Repair {
  stepId: string;
  /** Step the repair re-ran (defaults to `stepId`). */
  target: string;
  code: string;
  action: string;
  reason: string;
  outcome: RepairOutcome | null;
}
export type RepairOutcome = "pending" | "succeeded" | "failed" | "skipped";

const OUTCOMES: readonly RepairOutcome[] = ["pending", "succeeded", "failed", "skipped"];
const outcomeOf = (v: unknown): RepairOutcome | null => (OUTCOMES.includes(v as RepairOutcome) ? (v as RepairOutcome) : null);

/** Apply a `repairOutcome` event: settles the newest still-pending repair of that step / target. */
export function settleRepair(list: readonly Repair[], p: Record<string, unknown>): Repair[] {
  const outcome = outcomeOf(p["outcome"]);
  if (!outcome) return [...list];
  const stepId = typeof p["stepId"] === "string" ? (p["stepId"] as string) : "";
  const target = typeof p["target"] === "string" ? (p["target"] as string) : stepId;
  const out = [...list];
  for (let i = out.length - 1; i >= 0; i--) {
    const r = out[i]!;
    if ((r.stepId === stepId || r.target === target) && (r.outcome === "pending" || r.outcome === null)) {
      out[i] = { ...r, outcome };
      return out;
    }
  }
  return out;
}

/** Parse a job result's `bounds` ({ min, max, center, radius }); malformed values give null. */
export function resultBoundsOf(v: unknown): JobResultBounds | null {
  const b = v as Partial<JobResultBounds> | null | undefined;
  const vec = (x: unknown): x is [number, number, number] => Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === "number" && Number.isFinite(n));
  if (!b || typeof b !== "object" || !vec(b.min) || !vec(b.max)) return null;
  const center = vec(b.center) ? b.center : ([0, 1, 2].map((i) => (b.min![i]! + b.max![i]!) / 2) as [number, number, number]);
  const radius = typeof b.radius === "number" && Number.isFinite(b.radius) && b.radius >= 0 ? b.radius : Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2;
  return { min: b.min, max: b.max, center, radius };
}

function displacedOf(v: unknown): { userId: string; position: number[] }[] {
  if (!Array.isArray(v)) return [];
  return v.filter((d): d is { userId: string; position: number[] } => !!d && typeof d.userId === "string" && Array.isArray(d.position) && d.position.length === 3);
}

/** Alternatives set status from the server (`running` / `ready` / null are still open). */
export function altStatusOf(status: string | null | undefined): "open" | "chosen" | "discarded" | "failed" {
  return status === "chosen" || status === "discarded" || status === "failed" ? status : "open";
}

export interface Candidate {
  id: string;
  label: string;
  position: [number, number, number] | null;
}

/** The server's `clarification.candidates` (`[{ id, label, position }]`); malformed entries are dropped. */
export function parseCandidates(v: unknown): Candidate[] | null {
  if (!Array.isArray(v)) return null;
  const out: Candidate[] = [];
  for (const c of v as Record<string, unknown>[]) {
    if (!c || typeof c !== "object" || typeof c["id"] !== "string" || !c["id"]) continue;
    const p = c["position"];
    const position = Array.isArray(p) && p.length === 3 && p.every((n) => typeof n === "number" && Number.isFinite(n)) ? ([p[0], p[1], p[2]] as [number, number, number]) : null;
    out.push({ id: c["id"] as string, label: typeof c["label"] === "string" && c["label"] ? (c["label"] as string) : "Something", position });
  }
  return out;
}

/**
 * The server's candidates as the UI numbers them (max 9, keyboard 1-9): the server's label, or the
 * entity's current name when the label is missing; entities no longer in the world keep their
 * position so the tag still points at the place.
 */
export function serverCandidates(list: readonly Candidate[], entity: (id: string) => { name: string } | null): { id: string; name: string; position: [number, number, number] | null; guess: false }[] {
  return list
    .filter((c) => entity(c.id) || c.position)
    .slice(0, 9)
    .map((c) => ({ id: c.id, name: c.label && c.label !== "Something" ? c.label : (entity(c.id)?.name ?? c.label), position: c.position, guess: false as const }));
}

/** Append work labels, keeping order and dropping repeats of the same label on the same step. */
export function mergeWorkLog(log: readonly WorkLabel[], add: readonly WorkLabel[]): WorkLabel[] {
  const out = [...log];
  for (const w of add) {
    if (!w.label || out.some((x) => x.stepId === w.stepId && x.label === w.label)) continue;
    out.push(w);
  }
  return out.slice(-200);
}

/** One step's work history, oldest first (the live label is shown separately). */
export function stepHistory(m: Pick<JobModel, "workLog">, stepId: string): string[] {
  return m.workLog.filter((w) => w.stepId === stepId).map((w) => w.label);
}

const boxOf = (v: unknown): Box | null => {
  const b = v as { min?: unknown; max?: unknown } | null;
  return b && Array.isArray(b.min) && Array.isArray(b.max) && b.min.length === 3 && b.max.length === 3 ? { min: b.min as number[], max: b.max as number[] } : null;
};

/** A `placement { position, bounds }` from a job view or event: its bounds, else a 6 m box at its position. */
export function placementBoxOf(v: unknown): Box | null {
  if (!v || typeof v !== "object") return null;
  const pl = v as { position?: unknown; bounds?: unknown };
  const b = boxOf(pl.bounds);
  if (b && [...b.min, ...b.max].every((n) => typeof n === "number" && Number.isFinite(n))) return b;
  const pos = pl.position;
  if (Array.isArray(pos) && pos.length >= 2 && pos.every((n) => typeof n === "number" && Number.isFinite(n))) {
    // [x, z] or [x, y, z]
    const [x, y, z] = pos.length === 2 ? [pos[0] as number, 0, pos[1] as number] : [pos[0] as number, pos[1] as number, pos[2] as number];
    return { min: [x - 3, y - 1, z - 3], max: [x + 3, y + 6, z + 3] };
  }
  return null;
}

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
  if (typeof v.awaitingChoice === "boolean") next.awaitingChoice = v.awaitingChoice;
  const placed = placementBoxOf(v.placement);
  if (placed) next.placement = placed;
  if (!own) return next;
  next.own = own;
  next.steps = own.steps ?? next.steps;
  next.error = own.error ?? null;
  if (own.plan?.reply) next.reply = own.plan.reply;
  if (own.clarification) {
    next.question = own.clarification.question;
    next.answered = own.clarification.answer !== null;
    const c = parseCandidates(own.clarification.candidates);
    if (c) next.candidates = c;
  }
  if (Array.isArray(own.workLabels)) next.workLog = mergeWorkLog(next.workLog, own.workLabels.filter((w) => w && typeof w.stepId === "string" && typeof w.label === "string"));
  if (own.preview) next.preview = { reasons: next.preview?.reasons ?? [], affected: own.preview.affected, bounds: own.preview.bounds, ghostIds: own.preview.ghostIds };
  else if (own.status !== "preview") next.preview = null;
  if (own.result) next.done = { revision: own.result.revision, roots: own.result.roots, notes: own.result.notes, bounds: resultBoundsOf(own.result.bounds), displaced: displacedOf(own.result.displaced) };
  if (own.alternatives) {
    const status = altStatusOf(own.alternatives.status);
    next.alternatives = { setId: own.alternatives.setId, count: next.alternatives?.setId === own.alternatives.setId ? next.alternatives.count : 0, status };
  }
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
    next.scopedChecks = [];
    next.done = null;
    next.awaitingChoice = false;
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
  // The server's resolved placement can ride on any progress event (first one onwards).
  const placed = placementBoxOf(p["placement"]);
  if (placed) next.placement = placed;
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
      if (next.status === "queued") {
        next.failedSteps = [];
        next.scopedChecks = [];
      }
      break;
    }
    case "plan":
      if (typeof p["reply"] === "string") next.reply = p["reply"] as string;
      if (typeof p["provider"] === "string") next.provider = { name: p["provider"] as string, ...(typeof p["model"] === "string" ? { model: p["model"] as string } : {}) };
      break;
    case "work":
      next.work = { stepId, label: typeof p["label"] === "string" ? (p["label"] as string) : null, fraction: Number(p["fraction"]) || 0 };
      if (next.work.label && stepId) next.workLog = mergeWorkLog(m.workLog, [{ stepId, label: next.work.label, at: e.at }]);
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
        const others = m.scopedChecks.filter((c) => c.stepId !== stepId);
        if (check?.metrics?.["unchangedByThisJob"] === true && check.metrics["worldPass"] === false) next.scopedChecks = [...others, { stepId, note: typeof p["note"] === "string" && p["note"] ? (p["note"] as string) : null }];
        else if (others.length !== m.scopedChecks.length) next.scopedChecks = others;
      }
      if (next.work?.stepId === stepId) next.work = null;
      if (next.waiting?.stepId === stepId) next.waiting = null;
      break;
    case "repair":
      next.repairs = [...m.repairs, { stepId, target: typeof p["target"] === "string" && p["target"] ? (p["target"] as string) : stepId, code: String(p["code"] ?? ""), action: String(p["action"] ?? ""), reason: String(p["reason"] ?? ""), outcome: outcomeOf(p["outcome"]) }].slice(-20);
      break;
    case "repairOutcome":
      next.repairs = settleRepair(m.repairs, p);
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
      next.candidates = parseCandidates(p["candidates"]);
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
      next.done = { revision: typeof p["revision"] === "number" ? (p["revision"] as number) : null, roots: (p["roots"] as string[]) ?? [], notes: (p["notes"] as string[]) ?? [], bounds: resultBoundsOf(p["bounds"]), displaced: displacedOf(p["displaced"]) };
      if (typeof p["awaitingChoice"] === "boolean") next.awaitingChoice = p["awaitingChoice"] as boolean;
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
  // Alternatives still open: the build is held for the player's pick, not "applied" yet. A chosen /
  // discarded set (polled) wins over a stale server flag.
  if (m.status === "applied" && (m.alternatives ? m.alternatives.status === "open" : m.awaitingChoice)) return "pick";
  if (m.status === "applied" && m.steps.some((s) => s.status === "failed" || s.status === "skipped")) return "partial";
  return m.status;
}

/** Submitted but nothing measurable yet: queued or planning with no active step or work label. */
export function isThinking(m: JobModel): boolean {
  if (m.stopping || m.waiting || uiState(m) === "needs-input") return false;
  if (m.status !== "queued" && m.status !== "planning") return false;
  return !m.steps.some((s) => s.status === "active" || s.status === "done");
}

/**
 * What the job is doing right now, in the server's words: a waiting label, the live `work` label of
 * the active step, the active step's own label, or the status word.
 */
export function currentLabel(m: JobModel): string {
  if (m.stopping) return "Stopping…";
  const st = uiState(m);
  if (st === "needs-input") return "Waiting for your answer";
  if (st === "pick") return PICK_LABEL;
  if (m.waiting && ACTIVE.includes(m.status)) return m.waiting.label;
  const active = m.steps.find((s) => s.status === "active");
  if (m.work?.label && active && m.work.stepId === active.key) return m.work.label;
  if (active) return active.label;
  switch (m.status) {
    case "queued":
    case "planning":
      return "Your agent is thinking…";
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
      return conflictInfo(m)?.applied === "onTop" ? "Added" : "Someone changed that place first";
  }
}

/**
 * What a commit conflict did to this job (the `conflict` event: `report` + `committedOperationIds`).
 * - `none`: someone changed the same thing first, nothing of this job was applied (status `conflict`).
 * - `partial`: some steps were applied before the conflict stopped the rest.
 * - `onTop`: the job went on (automatic rebuild / rebase) and was applied after the other change.
 * `by` / `byAgent`: who made the other change (first conflicting value's author), `ids`: what it touched.
 */
export interface ConflictInfo {
  applied: "none" | "partial" | "onTop";
  by: string | null;
  byAgent: boolean;
  ids: string[];
}

export function conflictInfo(m: Pick<JobModel, "status" | "conflict" | "done" | "own">): ConflictInfo | null {
  const c = m.conflict;
  if (m.status !== "conflict" && !(m.status === "applied" && c)) return null;
  const report = (c?.["report"] ?? null) as { changes?: unknown[]; reads?: unknown[] } | null;
  const all = [...(Array.isArray(report?.changes) ? report.changes : []), ...(Array.isArray(report?.reads) ? report.reads : [])] as { class?: string; id?: string; currentAuthor?: { userId?: string; via?: string } | null; occupants?: string[] }[];
  const hit = all.find((x) => x.class === "conflict:value" && x.currentAuthor?.userId);
  const ids = [...new Set(all.flatMap((x) => (x.class?.startsWith("conflict:") ? [...(x.id ? [x.id] : []), ...(x.occupants ?? [])] : [])))];
  const committed = Array.isArray(c?.["committedOperationIds"]) ? (c["committedOperationIds"] as unknown[]).length : 0;
  const applied: ConflictInfo["applied"] = m.status === "applied" || m.done || (m.own?.appliedRevision ?? null) !== null ? "onTop" : committed > 0 ? "partial" : "none";
  return { applied, by: hit?.currentAuthor?.userId ?? null, byAgent: hit?.currentAuthor?.via === "agent", ids };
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
 * The failure as the card shows it (spec 4.8, review P0-01): the server's player sentence when the
 * error has a `category` (its icon and action come from the category), fixed copy by code for old
 * records. `details.technical` and codes stay in Behind the world.
 */
export function failureView(m: Pick<JobModel, "status" | "error">): FailureView | null {
  if (m.status !== "failed" || !m.error) return null;
  return describeFailure(m.error);
}

/** Plain failure sentence (see {@link failureView}). */
export function failureLine(m: Pick<JobModel, "status" | "error">): string | null {
  return failureView(m)?.text ?? null;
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

/**
 * Template provenance from the job's own fields (`provider.name` / `planner.source`), never from the
 * prompt text, and the plain reason when the template stood in for a model.
 */
export function templateInfo(m: Pick<JobModel, "provider" | "own">): { template: boolean; reason: string | null } {
  const planner = m.own?.planner ?? null;
  const template = m.provider?.name.toLowerCase() === "template" || planner?.source === "template";
  const raw = planner?.fallbackReason;
  const reason = template && typeof raw === "string" && raw.trim() ? raw.trim() : null;
  return { template, reason };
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
