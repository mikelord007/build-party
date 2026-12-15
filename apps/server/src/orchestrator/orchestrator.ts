/**
 * The job orchestrator: claims durable jobs, plans with the agent provider, executes plan steps with
 * real tools in the builder's workspace (inspect -> act -> check -> repair), validates, previews or
 * commits typed proposals through the same commit path as manual edits, and reports truthful
 * progress. Every write is fenced (lease token + protocol fence), so a cancelled or superseded run
 * can never commit; deterministic entity / operation ids make a crashed job resume exactly once.
 */
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  type AttributedProposal,
  type Change,
  type ConflictReport,
  can,
  type JobEvent,
  type JobRecord,
  type DisplacedAvatar,
  type JobPlacement,
  type JobResultBounds,
  type JobStep,
  type Role,
  type WorldState,
  jobResultBounds,
  worldBounds,
} from "@buildparty/protocol";
import { type AgentProviderBundle } from "../ai/factory.js";
import { modelFor } from "../ai/models.js";
import { estimateCostMicros } from "../ai/models.js";
import { AgentError, type AgentTurnResult, type ChatImage, type ChatMessage, MAX_TURN_IMAGE_BYTES, ToolError, addUsage, emptyUsage, type TokenUsage } from "../ai/provider.js";
import type { AssetAvailability, AssetProvider } from "../assets-provider/provider.js";
import type { BranchHost } from "../commit/registry.js";
import type { CommitAsset, OpResult } from "../commit/commit-service.js";
import type { ServerConfig } from "../config/config.js";
import type { Db } from "../db/db.js";
import { applyJobEvent, type LeasedJob, recoverExpiredJobLeases, releaseJobLease } from "../db/repos/jobs.js";
import { recordUsage } from "../db/repos/usage.js";
import { getMembership } from "../db/repos/worlds.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import type { BehaviourCompiler } from "./behaviour.js";
import { assetProviderLine, buildContext, PLANNER_SYSTEM, REPAIR_SYSTEM } from "./context.js";
import { doneLine, jobErrorFor, previewLine, stripIdsAndCoords, uniqueLines } from "./failure-copy.js";
import { fixturePlanner, fixtureRepair } from "./fixture-planner.js";
import { ACT_TOOLS, parseActArgs, Plan, type PlanStep, Repair, repairSchemaFor, STEP_ID_RE } from "./plan.js";
import { ensureDrivableVehicles } from "./vehicles.js";
import { SCENERY_ROOT, sceneryYield } from "./decorate.js";
import {
  addThreadMessage,
  type AgentJobKind,
  type AgentJobState,
  appendMemory,
  appendProgress,
  type Checkpoint,
  claimAgentJob,
  getAgentState,
  getMemory,
  heartbeatAgentJob,
  jobPlacement,
  lastAppliedJob,
  listThread,
  patchAgentState,
  type PlanMeta,
  savePlacement,
  saveStepCheckpoint,
  tagInProduction,
} from "./store.js";
import { needsHighCostConfirmation, planCostEstimate, spendCapCrossed } from "./submit.js";
import { ACT_TOOL_DEFS, type ExecCtx, readTools, solidBoxesOf, type StepOutput } from "./tools.js";
import { findSafeSpawn, obstaclesFromWorld } from "@buildparty/simulation";
import { type StepAnchorInfo, WorldView } from "./world-view.js";
import { sanitizeRecipeParams } from "./world-plan.js";
import type { Workspaces } from "./workspace.js";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export interface OrchestratorHooks {
  /** Before a step executes (tests block here to cancel mid-generation). */
  beforeStep?(jobId: string, stepId: string): Promise<void> | void;
  /** After a step's tool returned (worker result imported), before it is checkpointed (tests cancel here). */
  afterStep?(jobId: string, stepId: string): Promise<void> | void;
  /** After all outputs were imported, before anything is committed (tests crash here). */
  beforeCommit?(jobId: string): Promise<void> | void;
}

/** Per-player state of the "Detailed 3D models" Settings switch (GET /worlds/:id/agent/usage). */
export interface DetailedModelsInfo {
  available: boolean;
  /** Player-facing model name, e.g. "Tripo" (null when none is set up). */
  modelName: string | null;
  reason: "notSetUp" | "dailyCap" | "userCount" | null;
  /** One-line player-facing reason when unavailable. */
  message: string | null;
  etaSeconds: number | null;
}

export interface OrchestratorOptions {
  db: Db;
  config: ServerConfig;
  logger: Logger;
  services: WorldServices;
  ai: AgentProviderBundle | { error: AgentError };
  assets: AssetProvider;
  workspaces: Workspaces;
  behaviours: BehaviourCompiler;
  workerId?: string;
  pollMs?: number;
  leaseTtlMs?: number;
  maxConcurrent?: number;
  hooks?: OrchestratorHooks;
  /** Max repair turns per job / per step. */
  repairs?: { perJob: number; perStep: number };
  /** Live avatars of a branch (room state); new builds keep clear of them. */
  avatarPositions?: (worldId: string, branchId: string) => ReadonlyArray<LiveAvatar>;
  /**
   * Called after a job committed when avatars ended up inside its solid parts anyway (e.g. they
   * walked in while it was being built): the room moves each to the given safe position.
   */
  onAvatarsDisplaced?: (worldId: string, branchId: string, displaced: DisplacedAvatar[], jobId: string) => void;
}

/** A live avatar position from the room (user id + world position). */
export interface LiveAvatar {
  userId: string;
  position: readonly number[];
}

/** Thrown to stop a run without touching the job (crash simulation, lease lost, cancelled). */
class Stop extends Error {
  constructor(readonly why: "crash" | "leaseLost" | "cancelled" | "shutdown" | "parked") {
    super(why);
  }
}

/** Typed job failure. */
export class JobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details?: unknown,
    /** Plan step that failed, when one did. */
    readonly stepId?: string,
  ) {
    super(message);
  }
}

/** Simulated process crash (tests): the run stops dead, leaving its lease to expire. */
export class SimulatedCrash extends Error {}

interface Run {
  leased: LeasedJob;
  job: JobRecord;
  st: AgentJobState;
  ctl: AbortController;
  stop: Stop["why"] | null;
  host: BranchHost | null;
  role: Role;
  deadlineAt: number;
  usage: TokenUsage;
  done: Promise<void> | null;
  lastPush: number;
  /** Last persisted work label per step (a changed label is persisted; fractions stay live-only). */
  workLabels: Map<string, string>;
  /** Persisted work labels this run (bounded). */
  workPersisted: number;
  notes: string[];
}

export interface HubEvent {
  id: number;
  jobId: string;
  creatorId: string;
  worldId: string;
  /** Draft branch the job runs on (room routing of private hints such as `focus`). */
  branchId: string;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}

const ACTIVE = new Set(["planning", "generating", "validating", "committing"]);
/** AI provider failures surfaced as the protocol code `agentUnavailable` (provider down / not configured). */
const AGENT_UNAVAILABLE_KINDS: ReadonlySet<string> = new Set(["not_configured", "auth", "rate_limit", "overloaded", "server", "network"]);
/** Cap on persisted `work` label events per job run (labels change rarely; this bounds a chatty worker). */
const MAX_PERSISTED_WORK_LABELS = 200;

/** Providers whose adapters send ChatMessage images to the model. */
const IMAGE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai"]);
const NON_REPAIRABLE = new Set(["cancelled", "agentUnavailable", "highCostConfirmationRequired", "dailySpendUser", "dailySpendGlobal","providerNotConfigured","permissionDenied", "deadlineExceeded", "dependencyMissing", "worldUnavailable", "nothingToUndo", "noSelection", "noHitPoint"]);

/**
 * Why a validated job stops as a preview waiting for Apply (empty: it commits straight away).
 *
 * World-creation pieces are the world the person just asked for, so they are not held for a large
 * terrain reshape or a plan-level confirmation (live bug Dec 2026: the race track of "a tropical island
 * ... and a kart race" levelled its ~100 x 90 m footprint, parked as a preview, and the karts and the
 * race round, which wait for the `track` tag, failed with "no track here"). Deletions, expensive
 * generation and explicit confirmations still ask; player requests keep every reason.
 */
export function previewReasons(a: { kind: AgentJobKind; askedPreview: boolean; planPreview: boolean; flags: ReadonlyArray<StepOutput["flags"]>; costCategory: string }): string[] {
  const creation = a.kind === "world_piece";
  const reasons: string[] = [];
  if (a.askedPreview) reasons.push("you asked to preview");
  if (a.planPreview && !creation) reasons.push("the plan asked for confirmation");
  for (const f of a.flags) {
    if (f.destructive) reasons.push("it removes objects");
    if (f.largeTerrain && !creation) reasons.push("it reshapes a large area of terrain");
    if (f.expensive) reasons.push("it uses expensive generation");
    if (f.needsConfirmation) reasons.push("it needs your confirmation");
  }
  // A creation piece's cost category is the planner's guess, already covered by the world creation
  // (live Dec 2026: the track piece was labelled "expensive", built, passed its drive and reach checks,
  // then parked as a preview, holding the race round). Expensive generation (flags) still asks.
  if (a.costCategory === "expensive" && !creation) reasons.push("it is expensive");
  return [...new Set(reasons)];
}

/** Retries kept for the person's own Retry when a world piece rebuilds itself after a conflict. */
/**
 * The plan's steps as they now run: earlier repairs' args replace the planned ones. Live Dec 2026 the
 * repair model saw the planned track args (size "medium", already fixed by repair 1) and rebuilt the
 * track from them, failing it with recipeInvalid again.
 */
export function stepsWithCurrentArgs(steps: readonly PlanStep[], currentArgs?: Readonly<Record<string, string>>): PlanStep[] {
  return steps.map((s) => (currentArgs?.[s.id] ? { ...s, argsJson: currentArgs[s.id]! } : s));
}

/** generateStructure args with the params its recipe rejects dropped (a repair can reintroduce them). */
export function sanitizeStepArgs(tool: string, argsJson: string): string {
  if (tool !== "generateStructure") return argsJson;
  try {
    const a = JSON.parse(argsJson) as Record<string, unknown>;
    const p = a?.params;
    if (typeof a?.kind !== "string" || !p || typeof p !== "object" || Array.isArray(p)) return argsJson;
    const params = sanitizeRecipeParams(a.kind, p as Record<string, unknown>);
    return params === p ? argsJson : JSON.stringify({ ...a, params });
  } catch {
    return argsJson;
  }
}

export const WORLD_PIECE_MAX_RETRIES = 4;

/**
 * May a commit conflict of pure additions rebuild the job automatically on the latest world?
 * Player jobs: once. World-creation pieces run side by side and often land next to each other (live:
 * the village and the dock were both placed at `landmark:beach0`; the dock's boats committed inside
 * the village footprint during each village build, so the village ended in `conflict` and the market
 * waiting for it failed): they rebuild until one retry is left for the person.
 */
export function mayAutoRebuild(a: { kind: AgentJobKind; retryCount: number; maxRetries: number }): boolean {
  return a.kind === "world_piece" ? a.retryCount < a.maxRetries - 1 : a.retryCount === 0;
}

/**
 * Close every repair still pending (or, on a failed job, every repair) with `outcome`; returns the
 * repair list as published to the client. A failed job never reports a repair as a success.
 */
export function settleRepairs(repairs: PlanMeta["repairs"] | undefined, outcome: "failed"): PlanMeta["repairs"] {
  if (!repairs) return [];
  for (const r of repairs) r.outcome = outcome;
  return repairs.map((r) => ({ ...r }));
}

const sha = (s: string, n = 16) => createHash("sha256").update(s).digest("hex").slice(0, n);
export const opIdFor = (jobId: string, stepId: string, phase: string, rebase = 0) => `op-${sha(`${jobId}|${stepId}|${phase}`, 24)}${rebase ? `-r${rebase}` : ""}`;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new ToolError("cancelled", "cancelled"));
      },
      { once: true },
    );
  });
}

function overlaps(a: { min: readonly number[]; max: readonly number[] }, b: { min: readonly number[]; max: readonly number[] }, shrink = 0.3): boolean {
  for (let i = 0; i < 3; i += 2) if (a.max[i]! - shrink <= b.min[i]! || b.max[i]! - shrink <= a.min[i]!) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------------------------

export class AgentOrchestrator {
  readonly workerId: string;
  readonly hub = new EventEmitter();
  private readonly running = new Map<string, Run>();
  private pollTimer: NodeJS.Timeout | null = null;
  private recoverTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private readonly ttl: number;
  private hubSeq = 0;

  constructor(readonly o: OrchestratorOptions) {
    this.workerId = o.workerId ?? `orc-${process.pid}-${randomBytes(4).toString("hex")}`;
    this.ttl = o.leaseTtlMs ?? o.config.quotas.jobLeaseTtlSec * 1000;
    this.hub.setMaxListeners(200);
  }

  get providerLabel(): { name: string; model?: string } {
    return "error" in this.o.ai ? { name: this.o.ai.error.provider } : this.o.ai.label;
  }

  get aiError(): AgentError | null {
    return "error" in this.o.ai ? this.o.ai.error : null;
  }

  /**
   * "Detailed 3D models" Settings switch info for one player. null = not applicable (Meshy servers
   * generate without the switch); procedural servers report "Not set up on this server". No ids,
   * amounts or gateway name: only the model name.
   */
  async detailedModels(userId: string): Promise<DetailedModelsInfo | null> {
    const assets = this.o.assets;
    if (assets.id === "meshy") return null;
    if (assets.id !== "livepeer") return { available: false, modelName: null, reason: "notSetUp", message: "Not set up on this server", etaSeconds: null };
    const av = await assets.availability(userId).catch((): AssetAvailability => ({ textTo3D: false, imageTo3D: false, reason: "signin" }));
    if (av.textTo3D) return { available: true, modelName: assets.displayName, reason: null, message: null, etaSeconds: av.etaSeconds ?? null };
    const reason = av.reason === "dailyCap" || av.reason === "userCount" ? av.reason : "notSetUp";
    const message = reason === "dailyCap" ? "Paused for today: daily budget reached" : reason === "userCount" ? "Paused for today: you've used today's detailed models" : "Not set up on this server";
    return { available: false, modelName: assets.displayName, reason, message, etaSeconds: null };
  }

  start(): void {
    if (this.pollTimer) return;
    this.stopped = false;
    this.pollTimer = setInterval(() => void this.tick(), this.o.pollMs ?? 500);
    this.pollTimer.unref();
    this.recoverTimer = setInterval(() => void this.recover(), Math.max(500, Math.floor(this.ttl / 2)));
    this.recoverTimer.unref();
    void this.tick();
  }

  /** Claim work now (after a submit / answer / accept). */
  kick(): void {
    if (this.pollTimer) setImmediate(() => void this.tick());
  }

  activeJobIds(): string[] {
    return [...this.running.keys()];
  }

  async recover(): Promise<void> {
    try {
      const r = await recoverExpiredJobLeases(this.o.db);
      for (const x of r) this.o.logger.warn("agent job lease expired; recovered", { jobId: x.jobId, action: x.action });
      if (r.length) this.kick();
    } catch (err) {
      this.o.logger.warn("lease recovery failed", { err });
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const max = this.o.maxConcurrent ?? this.o.config.quotas.jobConcurrencyGlobal;
      while (!this.stopped && this.running.size < max) {
        const leased = await claimAgentJob(this.o.db, { workerId: this.workerId, ttlMs: this.ttl, perWorld: this.o.config.quotas.jobConcurrencyPerWorld });
        if (!leased) break;
        this.launch(leased);
      }
    } catch (err) {
      if (!this.stopped) this.o.logger.warn("agent claim failed", { err });
    } finally {
      this.ticking = false;
    }
  }

  /** Graceful stop: running jobs are handed back to the queue (fenced retry) for another instance. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.recoverTimer) clearInterval(this.recoverTimer);
    this.pollTimer = this.recoverTimer = null;
    for (const r of this.running.values()) {
      r.stop ??= "shutdown";
      r.ctl.abort(new Stop("shutdown"));
    }
    await Promise.all([...this.running.values()].map((r) => r.done?.catch(() => undefined)));
  }

  /** Simulated crash (tests): stop heartbeats and abandon runs without releasing leases. */
  async kill(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.recoverTimer) clearInterval(this.recoverTimer);
    this.pollTimer = this.recoverTimer = null;
    for (const r of this.running.values()) {
      r.stop = "crash";
      r.ctl.abort(new Stop("crash"));
    }
    await Promise.all([...this.running.values()].map((r) => r.done?.catch(() => undefined)));
  }

  /** A user cancelled the job (status already `cancelled`): stop the local run immediately. */
  onCancelled(jobId: string): void {
    const r = this.running.get(jobId);
    if (r) {
      r.stop ??= "cancelled";
      r.ctl.abort(new Stop("cancelled"));
    }
    void this.o.assets.cancelJob(jobId).catch(() => undefined);
  }

  // -------------------------------------------------------------------------------------------
  // Events: private progress (creator only) + prompt-free shared summary
  // -------------------------------------------------------------------------------------------

  async publish(job: JobRecord, kind: string, payload: Record<string, unknown>, persist = true): Promise<void> {
    let id = 0;
    let at = new Date().toISOString();
    if (persist) {
      try {
        const row = await appendProgress(this.o.db, job.jobId, kind, payload);
        id = row.id;
        at = row.at.toISOString();
      } catch (err) {
        this.o.logger.warn("progress persist failed", { err, jobId: job.jobId });
      }
    } else id = -++this.hubSeq;
    const ev: HubEvent = { id, jobId: job.jobId, creatorId: job.creatorId, worldId: job.worldId, branchId: job.branchId, kind, payload, at };
    this.hub.emit("event", ev);
  }

  /** Push status to the room: private job.progress to the creator, public summary to everyone. */
  pushStatus(job: JobRecord, publicLabel: string): void {
    const bus = this.o.services.bus;
    bus.jobProgress(job.worldId, job.branchId, job.creatorId, {
      jobId: job.jobId,
      creatorId: job.creatorId,
      status: job.status,
      progress: job.progress,
      steps: job.steps,
      ...(job.error ? { error: job.error } : {}),
      operationIds: job.operationIds,
    });
    const terminal = job.status === "applied" || job.status === "cancelled" || job.status === "failed" || job.status === "conflict";
    bus.jobSummary(job.worldId, job.branchId, job.jobId, { jobId: job.jobId, creatorId: job.creatorId, status: job.status, progress: job.progress, label: publicLabel.slice(0, 80) });
    if (terminal) {
      setTimeout(() => bus.jobSummary(job.worldId, job.branchId, job.jobId, null), 8_000).unref();
    }
  }

  private async statusChanged(run: Run, extra?: Record<string, unknown>): Promise<void> {
    this.pushStatus(run.job, run.st?.publicLabel ?? "Agent is working");
    await this.publish(run.job, "status", { status: run.job.status, progress: run.job.progress, steps: run.job.steps, error: run.job.error ?? null, operationIds: run.job.operationIds, fence: run.job.fence, ...(extra ?? {}) });
  }

  // -------------------------------------------------------------------------------------------
  // Run lifecycle
  // -------------------------------------------------------------------------------------------

  private launch(leased: LeasedJob): void {
    const run: Run = {
      leased,
      job: leased.job,
      st: null as unknown as AgentJobState,
      ctl: new AbortController(),
      stop: null,
      host: null,
      role: "spectator",
      deadlineAt: Date.now() + this.o.config.quotas.jobDeadlineSec * 1000,
      usage: emptyUsage(),
      done: null,
      lastPush: 0,
      workLabels: new Map(),
      workPersisted: 0,
      notes: [],
    };
    this.running.set(leased.job.jobId, run);
    run.done = this.execute(run).finally(() => this.running.delete(leased.job.jobId));
  }

  private async execute(run: Run): Promise<void> {
    const jobId = run.job.jobId;
    // Lease heartbeat. Independent of the work: it keeps beating while the job waits in the
    // builder's serial tool queue (Workspaces.runTool) and during long model calls. One beat at a
    // time; a beat that throws (pool timeout, DB hiccup) is retried after 1 s instead of waiting a
    // full interval, so two slow beats in a row cannot let a healthy lease lapse.
    const every = Math.max(200, Math.floor(this.ttl / 4));
    let hbTimer: NodeJS.Timeout | null = null;
    let hbDone = false;
    let lastBeat = Date.now();
    const beat = (): void => {
      hbTimer = null;
      if (hbDone || run.stop === "crash") return;
      heartbeatAgentJob(this.o.db, { jobId, workerId: run.leased.workerId, leaseToken: run.leased.leaseToken, ttlMs: this.ttl })
        .then((r) => {
          if (r.ok) {
            const late = Date.now() - lastBeat;
            if (late > this.ttl) this.o.logger.warn("agent lease renewed after it lapsed", { jobId, sinceLastBeatMs: late });
            lastBeat = Date.now();
            return every;
          }
          if (!run.stop) {
            run.stop = r.status === "cancelled" ? "cancelled" : "leaseLost";
            if (run.stop === "leaseLost") this.o.logger.warn("agent lease lost", { jobId, status: r.status, sinceLastBeatMs: Date.now() - lastBeat });
            run.ctl.abort(new Stop(run.stop));
          }
          return null;
        })
        .catch((err: unknown) => {
          this.o.logger.warn("agent lease heartbeat failed; retrying", { jobId, err: (err as Error)?.message?.slice(0, 120), sinceLastBeatMs: Date.now() - lastBeat });
          return 1_000;
        })
        .then((next) => {
          if (next !== null && !hbDone) {
            hbTimer = setTimeout(beat, next);
            hbTimer.unref();
          }
        });
    };
    hbTimer = setTimeout(beat, every);
    hbTimer.unref();
    try {
      await this.pipeline(run);
    } catch (err) {
      await this.onRunError(run, err);
    } finally {
      hbDone = true;
      if (hbTimer) clearTimeout(hbTimer);
      if (run.host) await this.o.services.registry.release(run.host).catch(() => undefined);
    }
  }

  private async onRunError(run: Run, err: unknown): Promise<void> {
    const why = run.stop ?? (err instanceof Stop ? err.why : null);
    if (err instanceof SimulatedCrash || why === "crash") {
      run.stop = "crash";
      return; // leave everything as is: the lease expires and recovery requeues the job
    }
    if (why === "parked") return;
    if (why === "cancelled" || why === "leaseLost") {
      this.o.logger.info("agent run stopped", { jobId: run.job.jobId, why });
      return;
    }
    if (why === "shutdown") {
      // Hand the job back: fenced fail + retry, so another orchestrator resumes from the checkpoint.
      const f = await applyJobEvent(this.o.db, { jobId: run.job.jobId, event: { type: "fail", fence: run.job.fence, error: jobErrorFor({ code: "workerLost", message: "The server restarted; resuming.", retryable: true }) }, lease: run.leased }).catch(() => null);
      if (f?.ok) {
        const r = await applyJobEvent(this.o.db, { jobId: run.job.jobId, event: { type: "retry" } }).catch(() => null);
        if (r?.ok) run.job = r.job;
      }
      return;
    }
    const failure =
      err instanceof JobFailure
        ? err
        : err instanceof ToolError
          ? new JobFailure(err.code, err.message, err.retryable, err.details)
          : err instanceof AgentError
            ? AGENT_UNAVAILABLE_KINDS.has(err.kind)
              ? new JobFailure("agentUnavailable", err.kind === "not_configured" ? "The AI provider is not configured on this server." : `The AI provider is unavailable right now (${err.kind}).`, err.retryable, { kind: err.kind, provider: err.provider })
              : new JobFailure(`ai_${err.kind}`, `The planner failed (${err.kind}).`, err.retryable)
            : new JobFailure("internal", "Something went wrong while running this job.", true);
    if (!(err instanceof JobFailure) && !(err instanceof ToolError)) this.o.logger.error("agent job crashed", { err, jobId: run.job.jobId });
    else this.o.logger.warn("agent job failed", { jobId: run.job.jobId, code: failure.code });
    // P0-01: a short human message without coordinates / ids; the raw text goes to details.technical.
    const error = jobErrorFor({ code: failure.code, message: failure.message, retryable: failure.retryable, details: failure.details, ...(failure.stepId ? { stepId: failure.stepId } : {}) });
    const r = await applyJobEvent(this.o.db, {
      jobId: run.job.jobId,
      event: { type: "fail", fence: run.job.fence, error },
      lease: run.leased,
    }).catch(() => null);
    if (r?.ok) {
      run.job = r.job;
      await this.billUsage(run).catch(() => undefined);
      // A failed job fixed nothing: no repair of it may read as a success.
      const repairs = settleRepairs(run.st?.planMeta?.repairs, "failed");
      if (run.st?.planMeta && repairs.length) await patchAgentState(this.o.db, run.job.jobId, { planMeta: run.st.planMeta }).catch(() => undefined);
      // The reason is shown once, on the job card (error.message); the transcript line stays short.
      await addThreadMessage(this.o.db, { worldId: run.job.worldId, branchId: run.job.branchId, ownerId: run.job.creatorId, authorKind: "agent", body: "I couldn't finish that.", jobId: run.job.jobId }).catch(() => undefined);
      await this.statusChanged(run, repairs.length ? { repairs } : undefined);
    }
  }

  /** Apply a protocol event with this run's lease; fenced/lease-lost runs stop silently. */
  private async ev(run: Run, event: JobEvent): Promise<JobRecord> {
    if (run.ctl.signal.aborted) throw new Stop(run.stop ?? "cancelled");
    const r = await applyJobEvent(this.o.db, { jobId: run.job.jobId, event, lease: run.leased });
    if (!r.ok) {
      if (r.error.code === "leaseLost" || r.error.code === "staleFence") {
        run.stop ??= "leaseLost";
        throw new Stop(run.stop);
      }
      if (r.error.code === "illegalTransition") {
        run.stop ??= "cancelled";
        throw new Stop(run.stop);
      }
      throw new Error(`job event ${event.type} rejected: ${r.error.code}`);
    }
    run.job = r.job;
    return r.job;
  }

  private async progress(run: Run, stepId: string, stepStatus: JobStep["status"], progress?: number): Promise<void> {
    if (!run.job.steps.some((s) => s.key === stepId)) return;
    await this.ev(run, { type: "progress", fence: run.job.fence, step: stepId, stepStatus, ...(progress !== undefined ? { progress } : {}) });
    await this.statusChanged(run);
  }

  /** Release the lease and leave the job waiting (clarification / decision). */
  private async park(run: Run, waitingOn: string): Promise<never> {
    await patchAgentState(this.o.db, run.job.jobId, { waitingOn, resumable: false }, run.job.fence);
    if (ACTIVE.has(run.job.status)) await releaseJobLease(this.o.db, { jobId: run.job.jobId, workerId: run.leased.workerId, leaseToken: run.leased.leaseToken });
    run.stop = "parked";
    throw new Stop("parked");
  }

  // -------------------------------------------------------------------------------------------
  // Pipeline
  // -------------------------------------------------------------------------------------------

  private async pipeline(run: Run): Promise<void> {
    const db = this.o.db;
    const st = await getAgentState(db, run.job.jobId);
    if (!st) throw new JobFailure("stateMissing", "This job has no orchestration state.", false);
    run.st = st;
    if (st.resumable) await patchAgentState(db, run.job.jobId, { resumable: false });
    const m = await getMembership(db, run.job.worldId, run.job.creatorId);
    run.role = (m?.role ?? "spectator") as Role;
    if (!can(run.role, "prompt")) throw new JobFailure("permissionDenied", "Your role can no longer prompt the agent in this world.", false);
    if (run.job.status === "queued") {
      await this.ev(run, { type: "start", fence: run.job.fence });
      await this.statusChanged(run);
    }
    run.deadlineAt = (run.job.timings.startedAt ?? Date.now()) + this.o.config.quotas.jobDeadlineSec * 1000;
    try {
      run.host = await this.o.services.registry.acquire(run.job.worldId, run.job.branchId);
    } catch (err) {
      throw new JobFailure("worldBusy", "The world is open on another server right now.", true, { err: String(err) });
    }

    if (run.job.status === "planning") await this.plan(run);
    if (run.job.status === "generating") {
      await this.executeSteps(run);
      await this.ev(run, { type: "generated", fence: run.job.fence });
      await this.statusChanged(run);
    }
    if (run.job.status === "validating") await this.validate(run);
    if (run.job.status === "committing") await this.commit(run);
  }

  private view(run: Run, outputs?: ReadonlyMap<string, StepOutput>): WorldView {
    const steps = new Map<string, StepAnchorInfo>();
    for (const [id, o] of outputs ?? []) if (o.anchor) steps.set(id, o.anchor);
    return new WorldView(run.host!.service.state, run.job.selection, steps, this.liveAvatars(run).map((a) => a.position));
  }

  private liveAvatars(run: Run): LiveAvatar[] {
    try {
      return [...(this.o.avatarPositions?.(run.job.worldId, run.job.branchId) ?? [])].filter((a) => a && typeof a.userId === "string" && Array.isArray(a.position) && a.position.length >= 3 && a.position.every(Number.isFinite));
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------------- planning

  private async plan(run: Run): Promise<void> {
    const db = this.o.db;
    const job = run.job;
    let st = run.st;
    if (!st.plan) {
      const ai = this.o.ai;
      if ("error" in ai) throw new JobFailure("agentUnavailable", ai.error.message, false, { kind: "not_configured" });
      const view = this.view(run);
      const [thread, memory] = await Promise.all([listThread(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, limit: 12 }), getMemory(db, { userId: job.creatorId, worldId: job.worldId, branchId: job.branchId })]);
      const adjustOf = st.options.adjusts ? await getAgentState(db, st.options.adjusts) : null;
      // Effective text-to-3D for THIS job: a configured provider with budget / sign-in left, and for
      // Livepeer only when the player switched "Detailed 3D models" on (options.detailedModels).
      const assets = this.o.assets;
      const wantsAssets = assets.configured && (assets.id !== "livepeer" || st.options.detailedModels === true);
      const av = wantsAssets ? await assets.availability(job.creatorId).catch(() => null) : null;
      const textTo3D = !!av?.textTo3D;
      // The player asked for detailed models but they can't be made now: the reply says so honestly.
      const detailedUnavailable = assets.id === "livepeer" && wantsAssets && !textTo3D ? (av?.reason === "dailyCap" || av?.reason === "userCount" ? "paused" : "unavailable") : null;
      const adjust = adjustOf?.plan ? `The player is adjusting your previous plan (job ${st.options.adjusts}). Reuse it and change only what they ask:\n${JSON.stringify(adjustOf.plan.steps)}` : null;
      const extra = [assetProviderLine(textTo3D, assets.id === "livepeer" ? assets.displayName : null, detailedUnavailable), adjust].filter(Boolean).join("\n\n");
      const ctx = buildContext({ job, view, thread, memory, extra, budgetTokens: 5000, referenceImage: !!st.options.referenceImage });
      const messages: ChatMessage[] = [{ role: "user", text: job.prompt }];
      if (st.clarification) {
        messages.push({ role: "assistant", text: st.clarification.question });
        messages.push({ role: "user", text: st.clarification.answer ?? "(no answer)" });
      }
      const inProduction: string[] = [];
      for (const tag of ["castle", "village", "forest", "towers"]) if (await tagInProduction(db, { worldId: job.worldId, branchId: job.branchId, tag, excludeJobId: job.jobId })) inProduction.push(tag);
      const fast = isSimpleEdit(job.prompt, job.selection.selected.length);
      let plan: Plan | null = null;
      let errors: string[] = [];
      const meta: PlanMeta = {
        source: ai.provider.id === "fixture" ? "fixture" : "model",
        provider: ai.provider.id,
        model: null,
        latencyMs: 0,
        firstTokenMs: null,
        toolRounds: 0,
        toolCalls: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 },
        requestIds: [],
        fastPath: fast,
        contextTokens: ctx.tokens,
        repairs: [],
      };
      for (let attempt = 0; attempt < 2 && !plan; attempt++) {
        const mp = modelFor(ai.models, fast && attempt === 0 ? "fast" : "planning");
        const msgs = [...messages];
        if (errors.length) msgs.push({ role: "assistant", text: "(previous plan)" }, { role: "user", text: `Your plan was rejected by the server: ${errors.join("; ").slice(0, 1500)}. Return a corrected plan.` });
        const res: AgentTurnResult<Plan> = await ai.provider.run<Plan>({
          ...(mp.model ? { model: mp.model } : {}),
          effort: mp.effort,
          ...(ai.provider.id === "fixture" ? { fixture: fixturePlanner({ prompt: job.prompt, answer: st.clarification?.answer ?? null, view, inProduction, referenceImage: !!st.options.referenceImage }) } : {}),
          system: PLANNER_SYSTEM,
          context: ctx.text,
          messages: msgs,
          tools: readTools(() => view),
          allowedPermissions: ["read"],
          output: { name: "plan", schema: Plan },
          limits: { maxToolCalls: 8, maxOutputTokens: fast ? 6000 : 16000, maxIterations: fast ? 3 : 6, deadlineAt: Math.min(run.deadlineAt, Date.now() + 180_000), signal: run.ctl.signal },
          onEvent: (e) => {
            if (e.type === "tool_call") void this.publish(job, "tool", { name: e.name }, false);
          },
        });
        this.addTurn(meta, res);
        run.usage = addUsage(run.usage, res.usage);
        await this.billTurn(run, `plan${attempt ? `-${attempt}` : ""}${st.clarification ? "-c" : ""}`, res);
        // The fixture planner is scripted (its generateModel rules exercise the provider errors).
        errors = validatePlan(res.output, run.role, ai.provider.id === "fixture" ? {} : { textTo3D });
        if (errors.length === 0) {
          // Anything you would ride or drive is drivable by default (deterministic rule, validated steps).
          const v = ensureDrivableVehicles(res.output);
          if (v.added.length && validatePlan(v.plan, run.role).length === 0) {
            plan = v.plan;
            this.o.logger.info("vehicle rule", { jobId: job.jobId, steps: v.added, kinds: v.kinds });
          } else plan = v.added.length ? res.output : v.plan;
        } else this.o.logger.warn("plan rejected", { jobId: job.jobId, errors: errors.slice(0, 5) });
      }
      if (!plan) throw new JobFailure("planInvalid", `The plan could not be validated: ${errors.slice(0, 3).join("; ")}`.slice(0, 480), true);

      if (plan.clarification && plan.steps.length === 0) {
        if (st.clarification) throw new JobFailure("needsClarification", "I still couldn't tell what to build. Try describing it differently.", false);
        const candidates = clarificationCandidates(view, plan, job);
        const clarification = { question: plan.clarification, askedAt: Date.now(), answer: null, answeredAt: null, candidates };
        await patchAgentState(db, job.jobId, { clarification, planMeta: meta, publicLabel: "Waiting for an answer" }, job.fence);
        const question = stripIdsAndCoords(plan.clarification) || "What would you like me to build or change?";
        await addThreadMessage(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "agent", body: question, jobId: job.jobId });
        await this.publish(job, "clarification", { question, candidates });
        run.st = { ...st, clarification };
        this.pushStatus(job, "Waiting for an answer");
        await this.park(run, "clarification");
      }
      const publicLabel = publicLabelFor(plan);
      await patchAgentState(db, job.jobId, { plan, planMeta: meta, produces: plan.produces.map((t) => t.toLowerCase().slice(0, 32)), publicLabel, waitingOn: null }, job.fence);
      st = run.st = { ...st, plan, planMeta: meta, publicLabel, produces: plan.produces };
      // Model-written text reaches the player: never with coordinates or entity ids.
      const reply = stripIdsAndCoords(plan.reply) || "On it.";
      await addThreadMessage(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "agent", body: reply + (meta.source === "fixture" ? " [fixture planner: deterministic rules, not an AI model]" : ""), jobId: job.jobId });
      await this.publish(job, "plan", { reply, intent: plan.intent, steps: plan.steps.map((s) => ({ id: s.id, tool: s.tool, label: s.label, dependsOn: s.dependsOn, waitFor: s.waitFor })), successConditions: plan.successConditions, provider: meta.provider, model: meta.model, latencyMs: meta.latencyMs, fastPath: meta.fastPath });
    }
    const plan = st.plan!;
    // High-cost gate after planning: the plan, not the prompt, decides how much it fans out.
    const cost = planCostEstimate(this.o.config, plan);
    if (!st.options.highCostConfirmed && needsHighCostConfirmation(cost)) {
      await this.publish(job, "highCost", { estimate: cost });
      throw new JobFailure("highCostConfirmationRequired", `This plan would start ${cost.generations} expensive generation${cost.generations === 1 ? "" : "s"} (about $${cost.estimatedUsd.toFixed(2)}). Retry with confirmHighCost to go ahead.`, true, { estimate: cost });
    }
    await this.ev(run, { type: "planned", fence: run.job.fence, steps: plan.steps.map((s) => ({ key: s.id, label: s.label.slice(0, 120), status: "pending" as const })) });
    await this.statusChanged(run);
  }

  private addTurn(meta: PlanMeta, res: AgentTurnResult<unknown>): void {
    meta.model = res.model;
    meta.latencyMs += res.latencyMs;
    meta.firstTokenMs ??= res.firstTokenMs;
    meta.toolRounds += Math.max(0, res.iterations - 1);
    meta.toolCalls.push(...res.toolCalls.map((c) => ({ name: c.name, ok: c.ok, code: c.code, ms: c.durationMs })));
    meta.usage.inputTokens += res.usage.inputTokens;
    meta.usage.outputTokens += res.usage.outputTokens;
    meta.usage.cacheReadTokens += res.usage.cacheReadTokens;
    meta.usage.cacheWriteTokens += res.usage.cacheWriteTokens;
    meta.usage.requests += res.usage.requests;
    meta.requestIds.push(...res.requestIds.filter((x): x is string => !!x));
    if (res.requestIds.length) this.o.logger.info("agent turn", { provider: res.provider, model: res.model, requestIds: res.requestIds, latencyMs: res.latencyMs, input: res.usage.inputTokens, output: res.usage.outputTokens, cacheRead: res.usage.cacheReadTokens });
  }

  private addRepairTurn(meta: PlanMeta, res: AgentTurnResult<unknown>): void {
    const t = (meta.repairTurns ??= { count: 0, models: [], latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 } });
    t.count += 1;
    if (res.model && !t.models.includes(res.model)) t.models.push(res.model);
    t.latencyMs += res.latencyMs;
    t.usage.inputTokens += res.usage.inputTokens;
    t.usage.outputTokens += res.usage.outputTokens;
    t.usage.cacheReadTokens += res.usage.cacheReadTokens;
    t.usage.cacheWriteTokens += res.usage.cacheWriteTokens;
    t.usage.requests += res.usage.requests;
    meta.requestIds.push(...res.requestIds.filter((x): x is string => !!x));
    if (res.requestIds.length) this.o.logger.info("agent repair turn", { provider: res.provider, model: res.model, requestIds: res.requestIds, latencyMs: res.latencyMs, input: res.usage.inputTokens, output: res.usage.outputTokens, cacheRead: res.usage.cacheReadTokens });
  }

  /** Bill one provider turn, idempotently per (job, turn): replays after a crash never bill twice. */
  private async billTurn(run: Run, turnKey: string, res: AgentTurnResult<unknown>): Promise<void> {
    const u = res.usage;
    await recordUsage(this.o.db, {
      jobId: run.job.jobId,
      category: `ai:${turnKey}`.slice(0, 40),
      userId: run.job.creatorId,
      worldId: run.job.worldId,
      provider: res.provider,
      inputTokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens,
      outputTokens: u.outputTokens,
      estimatedCostMicros: estimateCostMicros(res.provider, res.model, u),
    });
  }

  private async billUsage(_run: Run): Promise<void> {
    /* turns are billed as they happen (billTurn); nothing to add at the end */
  }

  // ---------------------------------------------------------------------------------- execution

  private async executeSteps(run: Run): Promise<void> {
    const db = this.o.db;
    const plan = run.st.plan!;
    // One object: placements recorded by running steps land in the same checkpoint that is saved.
    const cp: Checkpoint = (run.st.checkpoint ??= {});
    cp.args ??= {};
    cp.attempts ??= {};
    cp.repairsUsed ??= 0;
    const outputs = new Map<string, StepOutput>();
    const skipped = new Set<string>();
    for (const [id, c] of Object.entries(cp.steps ?? {})) outputs.set(id, c.output);
    const byId = new Map(plan.steps.map((s) => [s.id, s]));
    const pending = new Set(plan.steps.map((s) => s.id).filter((id) => !outputs.has(id)));
    const running = new Map<string, Promise<{ id: string; out?: StepOutput; err?: unknown }>>();
    const perStep = this.o.repairs?.perStep ?? 2;
    const perJob = this.o.repairs?.perJob ?? 4;
    const total = plan.steps.length;
    const lastJob = await lastAppliedJob(db, { userId: run.job.creatorId, worldId: run.job.worldId, branchId: run.job.branchId, excludeJobId: run.job.jobId });

    for (const id of outputs.keys()) await this.progress(run, id, "done");

    const dependents = (id: string): string[] => {
      const out = new Set<string>();
      const walk = (x: string) => {
        for (const s of plan.steps) if (s.dependsOn.includes(x) && !out.has(s.id)) out.add(s.id), walk(s.id);
      };
      walk(id);
      return [...out];
    };

    const startStep = (step: PlanStep) => {
      const p = (async () => {
        try {
          const out = await this.runStep(run, step, cp.args![step.id] ?? step.argsJson, cp.attempts![step.id] ?? 0, outputs, lastJob);
          return { id: step.id, out };
        } catch (err) {
          return { id: step.id, err };
        }
      })();
      running.set(step.id, p);
    };

    while (pending.size > 0 || running.size > 0) {
      if (run.ctl.signal.aborted) throw new Stop(run.stop ?? "cancelled");
      for (const id of [...pending]) {
        const s = byId.get(id)!;
        if (running.has(id)) continue;
        if (s.dependsOn.every((d) => outputs.has(d) || skipped.has(d))) {
          pending.delete(id);
          startStep(s);
        }
      }
      if (running.size === 0) throw new JobFailure("planDeadlock", "The plan's steps wait on each other.", false);
      const r = await Promise.race(running.values());
      running.delete(r.id);
      const step = byId.get(r.id)!;
      if (r.out) {
        outputs.set(r.id, r.out);
        const ok = await saveStepCheckpoint(db, run.job.jobId, run.job.fence, r.id, { status: "done", attempt: cp.attempts[r.id] ?? 0, output: r.out, argsJson: cp.args[r.id] ?? step.argsJson, at: Date.now() });
        if (!ok) throw new Stop("leaseLost");
        await this.progress(run, r.id, "done", Math.min(0.95, (outputs.size + skipped.size) / total));
        for (const rp of run.st.planMeta?.repairs ?? []) {
          if (rp.outcome !== "pending" || (rp.target ?? rp.stepId) !== r.id) continue;
          rp.outcome = "succeeded";
          await this.publish(run.job, "repairOutcome", { stepId: rp.stepId, target: rp.target ?? rp.stepId, outcome: "succeeded" });
        }
        if (r.out.anchor?.bounds || r.out.rootIds.length) await this.publish(run.job, "focus", { stepId: r.id, entityIds: r.out.rootIds.slice(0, 32), bounds: r.out.frame ?? r.out.anchor?.bounds ?? null });
        await this.publish(run.job, "step", { stepId: r.id, status: "done", summary: r.out.summary, note: r.out.note ?? null, check: r.out.check });
        continue;
      }
      const err = r.err;
      if (err instanceof Stop || run.ctl.signal.aborted) throw err instanceof Stop ? err : new Stop(run.stop ?? "cancelled");
      if (err instanceof SimulatedCrash) throw err;
      const te = err instanceof ToolError ? err : err instanceof JobFailure ? new ToolError(err.code, err.message, { retryable: err.retryable }) : null;
      if (!te) throw err;
      await this.progress(run, r.id, "failed").catch(() => undefined);
      const det = te.details === undefined ? null : JSON.stringify(te.details);
      const human = jobErrorFor({ code: te.code, message: te.message, retryable: te.retryable, details: te.details, stepId: r.id });
      // `message` is player-facing (no coordinates / ids); `technical` + `details` are for Behind the world.
      await this.publish(run.job, "step", { stepId: r.id, status: "failed", code: te.code, category: human.category, message: human.message, technical: te.message.slice(0, 300), details: det && det.length <= 2000 ? te.details : null });
      const attempts = (cp.attempts[r.id] ?? 0) + 1;
      cp.attempts[r.id] = attempts;
      if (NON_REPAIRABLE.has(te.code) || cp.repairsUsed >= perJob || attempts > perStep) {
        if (step.tool === "simulate" && te.code.startsWith("check_")) {
          // A check that still fails after the repairs: keep the result, say so truthfully.
          run.notes.push(`I couldn't confirm this check: ${step.label.charAt(0).toLowerCase()}${step.label.slice(1).replace(/\.$/, "")}.`);
          skipped.add(r.id);
          await this.progress(run, r.id, "skipped");
          continue;
        }
        throw new JobFailure(te.code, te.message, te.retryable, te.details, r.id);
      }
      const t0 = Date.now();
      const repair = await this.repairTurn(run, plan, step, cp.args[r.id] ?? step.argsJson, te, attempts, outputs, cp.args);
      cp.repairsUsed += 1;
      const outcome = repair.action === "retry" ? "pending" : repair.action === "abort" ? "failed" : "skipped";
      run.st.planMeta?.repairs.push({ stepId: r.id, code: te.code, action: repair.action, reason: repair.reason, ms: Date.now() - t0, target: byId.has(repair.stepId) ? repair.stepId : r.id, outcome });
      await this.publish(run.job, "repair", { stepId: r.id, code: te.code, action: repair.action, target: repair.stepId, reason: repair.reason, outcome });
      if (repair.action === "abort") throw new JobFailure(te.code, `${te.message} (${repair.reason})`.slice(0, 480), te.retryable, te.details, r.id);
      if (repair.action === "skip") {
        skipped.add(r.id);
        for (const d of dependents(r.id)) pending.delete(d), skipped.add(d);
        await this.progress(run, r.id, "skipped");
        continue;
      }
      const target = byId.has(repair.stepId) ? repair.stepId : r.id;
      const repaired = sanitizeStepArgs(byId.get(target)!.tool, repair.argsJson);
      const parsed = parseArgs(byId.get(target)!.tool, repaired);
      if (!parsed.ok) throw new JobFailure("repairInvalid", `The repair produced invalid arguments: ${parsed.error}`, true);
      cp.args[target] = repaired;
      if (target !== r.id) cp.attempts[target] = (cp.attempts[target] ?? 0) + 1;
      // Re-run the target and everything downstream of it.
      for (const id of [target, ...dependents(target)]) {
        if (running.has(id)) continue;
        outputs.delete(id);
        skipped.delete(id);
        pending.add(id);
      }
      pending.add(r.id);
      await patchAgentState(db, run.job.jobId, { checkpoint: { ...cp, steps: Object.fromEntries([...outputs].map(([id, out]) => [id, { status: "done" as const, attempt: cp.attempts![id] ?? 0, output: out, argsJson: cp.args![id] ?? byId.get(id)!.argsJson, at: Date.now() }])) }, planMeta: run.st.planMeta }, run.job.fence);
      for (const id of [target, ...dependents(target)]) if (run.job.steps.find((s) => s.key === id)?.status === "done") await this.progress(run, id, "pending");
    }
    run.st.checkpoint = { ...cp, steps: Object.fromEntries([...outputs].map(([id, out]) => [id, { status: "done" as const, attempt: cp.attempts![id] ?? 0, output: out, argsJson: cp.args![id] ?? byId.get(id)!.argsJson, at: Date.now() }])) };
    await patchAgentState(db, run.job.jobId, { checkpoint: run.st.checkpoint, planMeta: run.st.planMeta }, run.job.fence);
  }

  private async runStep(run: Run, step: PlanStep, argsJson: string, attempt: number, outputs: Map<string, StepOutput>, lastJob: Awaited<ReturnType<typeof lastAppliedJob>>): Promise<StepOutput> {
    const job = run.job;
    if (Date.now() > run.deadlineAt) throw new JobFailure("deadlineExceeded", "The job ran out of time.", false);
    const def = ACT_TOOL_DEFS[step.tool];
    if (def.costly && !can(run.role, "costlyOperation")) throw new ToolError("permissionDenied", `${step.tool} needs a builder or owner role`);
    if (def.costly) {
      // Daily spend caps hold between costly steps too (a running job can cross them).
      const over = await spendCapCrossed(this.o.db, this.o.config, { userId: job.creatorId, addUsd: this.o.config.quotas.assetGenerationCostUsd });
      if (over) throw new JobFailure(over.reason, over.reason === "dailySpendUser" ? "You've reached today's agent budget; stopped before the next expensive step." : "The server reached today's agent budget; stopped before the next expensive step.", false, over);
    }
    const parsed = parseArgs(step.tool, argsJson);
    if (!parsed.ok) throw new ToolError("invalidInput", `arguments for ${step.tool}: ${parsed.error}`);
    if (step.waitFor) await this.waitForTag(run, step, step.waitFor);
    await this.o.hooks?.beforeStep?.(job.jobId, step.id);
    await this.progress(run, step.id, "active");
    const host = run.host!;
    const ctx: ExecCtx = {
      job,
      stepId: step.id,
      attempt,
      view: this.view(run, outputs),
      head: host.service.head,
      disk: host.service.disk,
      workspaces: this.o.workspaces,
      prefabs: this.o.services.prefabs,
      assets: this.o.assets,
      behaviours: this.o.behaviours,
      outputs,
      signal: run.ctl.signal,
      deadlineAt: run.deadlineAt,
      lastJob: lastJob?.result ? { jobId: lastJob.jobId, roots: lastJob.result.roots, inverse: lastJob.result.inverse as Change[] } : null,
      referenceImage: run.st.options.referenceImage ?? null,
      detailedModels: run.st.options.detailedModels === true,
      log: (msg, data) => this.o.logger.info(msg, { jobId: job.jobId, stepId: step.id, ...(data ?? {}) }),
      live: () => host.service.state,
      liveRevision: () => host.service.head.revision,
      progress: (f, label) => {
        const now = Date.now();
        const lbl = label ? label.slice(0, 120) : null;
        const fraction = Math.round(f * 100) / 100;
        // A NEW label is persisted (replayed after a refresh and listed in the job detail as
        // workLabels); fraction-only updates are throttled and live-only.
        if (lbl && run.workLabels.get(step.id) !== lbl && run.workPersisted < MAX_PERSISTED_WORK_LABELS) {
          run.workLabels.set(step.id, lbl);
          run.workPersisted += 1;
          run.lastPush = now;
          void this.publish(job, "work", { stepId: step.id, fraction, label: lbl }, true);
          return;
        }
        if (now - run.lastPush < 400) return;
        run.lastPush = now;
        void this.publish(job, "work", { stepId: step.id, fraction, label: lbl }, false);
      },
      placed: (position, size) => {
        const r2 = (n: number) => Math.round(n * 100) / 100;
        const p = position.map(r2) as [number, number, number];
        const bounds = jobResultBounds([{ min: [p[0] - size.halfX, p[1], p[2] - size.halfZ], max: [p[0] + size.halfX, p[1] + size.height, p[2] + size.halfZ] }]);
        if (!bounds || !p.every(Number.isFinite)) return;
        const placement: JobPlacement = { position: p, bounds, estimated: !size.exact };
        const cp = (run.st.checkpoint ??= {});
        cp.placements = { ...(cp.placements ?? {}), [step.id]: placement };
        void savePlacement(this.o.db, job.jobId, job.fence, step.id, placement).catch(() => undefined);
        // Persisted progress event (replayed after a refresh) + private agent.focus with `placement`.
        void this.publish(job, "placement", { stepId: step.id, ...placement, job: jobPlacement(cp) });
      },
    };
    const out = await (def.execute as (a: unknown, c: ExecCtx) => Promise<StepOutput>)(parsed.value, ctx);
    this.tagProducedRoots(run, out);
    await this.o.hooks?.afterStep?.(job.jobId, step.id);
    if (step.tool === "generateModel" && out.flags.expensive) {
      await recordUsage(this.o.db, { jobId: job.jobId, category: `asset:${step.id}`.slice(0, 40), userId: job.creatorId, worldId: job.worldId, provider: this.o.assets.id, estimatedCostMicros: Math.round(this.o.config.quotas.assetGenerationCostUsd * 1_000_000) }).catch(() => undefined);
    }
    return out;
  }

  /**
   * A job that declares it produces exactly one tag (e.g. a world piece "ships") marks the new roots
   * of its steps with that tag, so other jobs' `waitFor` can find them: library prefabs carry only
   * their own template tags otherwise.
   */
  private tagProducedRoots(run: Run, out: StepOutput): void {
    const produces = run.st.plan?.produces ?? [];
    if (produces.length !== 1) return;
    const tag = produces[0]!.toLowerCase().slice(0, 32);
    for (const e of out.adds) {
      if (e.parent != null || !out.rootIds.includes(e.id)) continue;
      const tags = e.tags ?? [];
      if (!tags.includes(tag) && tags.length < 16) (e as { tags: string[] }).tags = [...tags, tag];
    }
    for (const p of out.prefabAdds) {
      if (p.parent != null) continue;
      const base = p.tags ?? this.o.services.prefabs.resolve(p.prefab, (p.params ?? {}) as never, { rootId: p.id })?.tags ?? [];
      if (!base.includes(tag) && base.length < 16) p.tags = [...base, tag];
    }
  }

  /**
   * The latest renderPreview PNG of this job, for a model that takes images (AI_SEND_PREVIEWS, default
   * on for anthropic). Only the image bytes go to the model (no hashes, paths or metadata), bounded by
   * MAX_TURN_IMAGE_BYTES; null when disabled, unsupported, absent, too large or unreadable.
   */
  private async previewForModel(run: Run, outputs: ReadonlyMap<string, StepOutput>): Promise<{ name: string; image: ChatImage } | null> {
    const ai = this.o.ai;
    if ("error" in ai || !this.o.config.ai.sendPreviews || !IMAGE_PROVIDERS.has(ai.provider.id)) return null;
    const last = [...outputs.values()].reverse().find((o) => o.tool === "renderPreview" && o.preview?.images.length);
    const img = last?.preview?.images.find((i) => /iso/i.test(i.name)) ?? last?.preview?.images[0];
    if (!img || !run.host) return null;
    try {
      const bytes = await run.host.service.disk.getBlob(img.hash);
      const png = bytes.byteLength > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      if (!png || bytes.byteLength > MAX_TURN_IMAGE_BYTES) return null;
      return { name: img.name.replace(/[^A-Za-z0-9 _.-]/g, "").slice(0, 40) || "preview", image: { mime: "image/png", bytes } };
    } catch {
      return null;
    }
  }

  private async waitForTag(run: Run, step: PlanStep, tag: string): Promise<void> {
    const job = run.job;
    let announced = false;
    let orphanSince: number | null = null;
    for (;;) {
      if (this.view(run).findTagged(tag)) break;
      // No producer for a few seconds (jobs may be submitted out of order): give up with a typed error.
      if (!(await tagInProduction(this.o.db, { worldId: job.worldId, branchId: job.branchId, tag, excludeJobId: job.jobId }))) {
        orphanSince ??= Date.now();
        if (Date.now() - orphanSince > 5_000) throw new ToolError("dependencyMissing", `nothing tagged '${tag}' exists and no job is building one`);
      } else orphanSince = null;
      if (!announced) {
        announced = true;
        await patchAgentState(this.o.db, job.jobId, { waitingOn: `dependency:${tag}` }, job.fence);
        await this.publish(job, "waiting", { stepId: step.id, label: `Waiting for ${tag === "castle" ? "the castle entrance" : `the ${tag}`}`, tag });
      }
      if (Date.now() > run.deadlineAt) throw new JobFailure("deadlineExceeded", `Gave up waiting for the ${tag}.`, true);
      await sleep(500, run.ctl.signal);
    }
    if (announced) await patchAgentState(this.o.db, job.jobId, { waitingOn: null }, job.fence);
  }

  /**
   * One repair: the fast model gets the plan, the failed step and the typed error, the same strict
   * read tools as the planning call (incl. checkStepArgs), and an output schema whose stepId is an
   * enum of this plan's steps. Repair arguments are validated with the same act-tool schemas as plan
   * steps; invalid ones go back to the model once, with the errors naming the allowed values, before
   * the job fails with repairInvalid.
   */
  private async repairTurn(run: Run, plan: Plan, step: PlanStep, argsJson: string, err: ToolError, attempt: number, outputs?: ReadonlyMap<string, StepOutput>, currentArgs?: Readonly<Record<string, string>>): Promise<Repair> {
    const ai = this.o.ai;
    if ("error" in ai) throw new JobFailure(err.code, err.message, err.retryable);
    const failed = { stepId: step.id, tool: step.tool, argsJson, error: { code: err.code, message: err.message, hint: err.hint ?? null, details: err.details ?? null } };
    const mp = modelFor(ai.models, "fast");
    const byId = new Map(plan.steps.map((s) => [s.id, s]));
    const view = this.view(run);
    const preview = outputs ? await this.previewForModel(run, outputs) : null;
    const messages: ChatMessage[] = [
      {
        role: "user",
        text: `Step ${step.id} failed with ${err.code}. Return one repair.${preview ? ` The attached image is the latest preview render (${preview.name}) of this job's work.` : ""}`,
        ...(preview ? { images: [preview.image] } : {}),
      },
    ];
    let lastError = "";
    let lastRepair: Repair | null = null;
    for (let round = 0; round < 2; round++) {
      const res = await ai.provider.run<Repair>({
        ...(mp.model ? { model: mp.model } : {}),
        effort: mp.effort,
        ...(ai.provider.id === "fixture" ? { fixture: async () => fixtureRepair({ failed: step, argsJson, code: err.code, details: err.details, plan, attempt }) } : {}),
        system: REPAIR_SYSTEM,
        context: `Plan:\n${JSON.stringify({ intent: plan.intent, steps: stepsWithCurrentArgs(plan.steps, currentArgs), successConditions: plan.successConditions })}\n\nFailed step:\n${JSON.stringify(failed).slice(0, 6000)}`,
        messages,
        tools: readTools(() => view),
        allowedPermissions: ["read"],
        output: { name: "repair", schema: repairSchemaFor(plan) },
        limits: { maxToolCalls: 4, maxOutputTokens: 4000, maxIterations: 4, deadlineAt: Math.min(run.deadlineAt, Date.now() + 60_000), signal: run.ctl.signal },
      });
      if (run.st.planMeta) this.addRepairTurn(run.st.planMeta, res);
      run.usage = addUsage(run.usage, res.usage);
      await this.billTurn(run, `repair-${step.id}-${attempt}${round ? `-v${round}` : ""}${run.job.retryCount ? `-r${run.job.retryCount}` : ""}`, res);
      const repair = res.output;
      lastRepair = repair;
      if (repair.action !== "retry") return repair;
      const target = byId.get(repair.stepId) ?? step;
      const parsed = parseActArgs(target.tool, repair.argsJson);
      if (parsed.ok) return { ...repair, stepId: target.id };
      lastError = `arguments for ${target.tool} (step ${target.id}): ${parsed.error}`;
      this.o.logger.warn("repair rejected", { jobId: run.job.jobId, stepId: target.id, error: lastError.slice(0, 300) });
      messages.push({ role: "assistant", text: JSON.stringify(repair).slice(0, 8000) }, { role: "user", text: `Your repair was rejected by the server: ${lastError.slice(0, 1500)}. Return a corrected repair (use checkStepArgs to validate argsJson first).` });
    }
    throw new JobFailure("repairInvalid", `The repair produced invalid arguments: ${lastError}`.slice(0, 480), true, { stepId: lastRepair?.stepId ?? step.id });
  }

  // ---------------------------------------------------------------------------------- validate

  private stepProposals(run: Run, mode: "live" | "ghost" | "edits"): Array<{ stepId: string; proposal: AttributedProposal; assets: Array<{ hash: string; kind: CommitAsset["kind"] }>; out: StepOutput; ghostIds: string[] }> {
    const plan = run.st.plan!;
    const cp = run.st.checkpoint;
    const out: ReturnType<AgentOrchestrator["stepProposals"]> = [];
    for (const s of plan.steps) {
      const o = cp.steps?.[s.id]?.output;
      if (!o) continue;
      const hasAdds = o.adds.length > 0 || o.prefabAdds.length > 0;
      const changes: Change[] = [];
      const ghostIds: string[] = [];
      if (mode !== "edits") {
        for (const e of o.adds) {
          changes.push({ op: "add", entity: mode === "ghost" ? { ...e, pending: true } : e } as Change);
          if (mode === "ghost") ghostIds.push(e.id);
        }
        for (const p of o.prefabAdds) {
          changes.push(p as Change);
          if (mode === "ghost") for (const id of o.prefabIds?.[p.id] ?? [p.id]) changes.push({ op: "set", id, field: "pending", value: true } as Change), ghostIds.push(id);
        }
      }
      if (mode === "live") changes.push(...o.changes);
      // Ghost previews never commit terrain or edits: those wait for Apply.
      else if (mode === "edits") changes.push(...o.changes);
      if (changes.length === 0) continue;
      const phase = mode === "edits" ? "edit" : "main";
      out.push({
        stepId: s.id,
        out: o,
        ghostIds,
        assets: o.assets,
        proposal: {
          schemaVersion: 1,
          operationId: cp.ops?.[`${s.id}:${phase}`] ?? opIdFor(run.job.jobId, s.id, phase),
          worldId: run.job.worldId,
          branchId: run.job.branchId,
          baseRevision: o.baseRevision,
          label: o.publicLabel.slice(0, 140),
          jobId: run.job.jobId,
          groupId: run.st.groupId,
          reads: o.reads,
          changes,
          actor: { userId: run.job.creatorId, role: run.role, via: "agent", jobId: run.job.jobId },
        } as AttributedProposal,
      });
    }
    return out;
  }

  private needsPreview(run: Run): { preview: boolean; reasons: string[] } {
    const reasons = previewReasons({
      kind: run.st.kind,
      askedPreview: !!run.st.options.preview,
      planPreview: !!run.st.plan?.preview,
      flags: Object.values(run.st.checkpoint.steps ?? {}).map((c) => c.output.flags),
      costCategory: run.job.costCategory,
    });
    return { preview: reasons.length > 0, reasons };
  }

  private async validate(run: Run): Promise<void> {
    const outputs = Object.values(run.st.checkpoint.steps ?? {}).map((c) => c.output);
    if (outputs.length === 0) throw new JobFailure("nothingToDo", "The plan produced no changes.", false);
    const failedCheck = outputs.find((o) => o.check && !o.check.pass && o.check.reason !== "notAvailable");
    if (failedCheck) throw new JobFailure(`check_${failedCheck.check!.test}`, failedCheck.check!.reason, true);
    const { preview, reasons } = this.needsPreview(run);
    await this.o.hooks?.beforeCommit?.(run.job.jobId);
    if (!preview) {
      await this.ev(run, { type: "validated", fence: run.job.fence, preview: false });
      await this.statusChanged(run);
      return;
    }
    // Preview: additions become pending ghosts now (no collision); edits/deletes wait for Apply.
    const ghosts = this.stepProposals(run, "ghost");
    const committed = await this.submit(run, ghosts, "preview");
    const ghostIds = ghosts.flatMap((g) => g.ghostIds);
    const rootIds = ghosts.flatMap((g) => g.out.rootIds);
    const st = run.host!.service.state;
    const affectedIds = new Set<string>([...rootIds, ...(run.st.plan?.affectedEntityIds ?? []), ...outputs.flatMap((o) => (o.changes.length ? o.rootIds : []))]);
    const affected = [...affectedIds].filter((id) => st.entities[id]).map((id) => ({ id, name: st.entities[id]!.name }));
    const present = [...affectedIds].filter((id) => st.entities[id]);
    // Frame the solid parts (not an approach path / moat); whole boxes for things with none.
    const solid = solidBoxesOf(st, present);
    const boxes = solid.length ? solid : present.map((id) => worldBounds(st, id));
    const bounds = boxes.length ? { min: [Math.min(...boxes.map((b) => b.min[0])), Math.min(...boxes.map((b) => b.min[1])), Math.min(...boxes.map((b) => b.min[2]))], max: [Math.max(...boxes.map((b) => b.max[0])), Math.max(...boxes.map((b) => b.max[1])), Math.max(...boxes.map((b) => b.max[2]))] } : null;
    const previewState = { operationIds: committed.operationIds, ghostIds, rootIds, affected, bounds };
    const ok = await patchAgentState(this.o.db, run.job.jobId, { preview: previewState }, run.job.fence);
    if (!ok) {
      await this.discardGhosts(run.job, run.st, previewState, run.role).catch(() => undefined);
      throw new Stop("cancelled");
    }
    run.st.preview = previewState;
    try {
      await this.ev(run, { type: "validated", fence: run.job.fence, preview: true, operationIds: committed.operationIds });
    } catch (err) {
      // Cancelled between the ghost commit and the transition: remove the ghosts again.
      await this.discardGhosts(run.job, run.st, previewState, run.role).catch(() => undefined);
      throw err;
    }
    await this.statusChanged(run);
    await this.publish(run.job, "preview", { reasons, affected, bounds, ghostIds, operationIds: committed.operationIds });
    await addThreadMessage(this.o.db, { worldId: run.job.worldId, branchId: run.job.branchId, ownerId: run.job.creatorId, authorKind: "agent", body: previewLine(Object.values(run.st.checkpoint.steps ?? {}).map((c) => c.output).filter((o) => o.tool !== "simulate" && o.tool !== "requestAlternatives" && o.tool !== "renderPreview").map((o) => o.publicLabel)), jobId: run.job.jobId });
    await this.park(run, "decision");
  }

  /** Remove preview ghosts (Cancel / Adjust, or a cancel racing the preview commit). */
  async discardGhosts(job: JobRecord, st: AgentJobState, preview: NonNullable<AgentJobState["preview"]>, role: Role): Promise<void> {
    if (preview.rootIds.length === 0) return;
    const host = await this.o.services.registry.acquire(job.worldId, job.branchId);
    try {
      const s = host.service.state;
      const roots = preview.rootIds.filter((id) => s.entities[id]?.pending === true);
      if (roots.length === 0) return;
      const p: AttributedProposal = {
        schemaVersion: 1,
        operationId: opIdFor(job.jobId, "preview", "discard"),
        worldId: job.worldId,
        branchId: job.branchId,
        baseRevision: host.service.head.revision,
        label: "Discarded an agent preview",
        jobId: job.jobId,
        groupId: st.groupId,
        reads: [],
        changes: roots.map((id) => ({ op: "delete", id, cascade: true }) as Change),
        actor: { userId: job.creatorId, role, via: "agent", jobId: job.jobId },
      } as AttributedProposal;
      await this.o.services.bus.submitProposals(job.worldId, job.branchId, [p]);
    } finally {
      await this.o.services.registry.release(host);
    }
  }

  // ---------------------------------------------------------------------------------- commit

  private async commit(run: Run): Promise<void> {
    const db = this.o.db;
    const job = run.job;
    let items: ReturnType<AgentOrchestrator["stepProposals"]>;
    const extra: AttributedProposal[] = [];
    if (run.st.preview) {
      // Preview accepted: make the ghosts real, then apply deferred edits.
      items = this.stepProposals(run, "edits");
      const s = run.host!.service.state;
      const ids = run.st.preview.ghostIds.filter((id) => s.entities[id]);
      if (ids.length)
        extra.push({
          schemaVersion: 1,
          operationId: opIdFor(job.jobId, "preview", "apply"),
          worldId: job.worldId,
          branchId: job.branchId,
          baseRevision: run.host!.service.head.revision,
          label: run.st.publicLabel.slice(0, 140),
          jobId: job.jobId,
          groupId: run.st.groupId,
          reads: [],
          changes: ids.map((id) => ({ op: "set", id, field: "pending", value: false }) as Change),
          actor: { userId: job.creatorId, role: run.role, via: "agent", jobId: job.jobId },
        } as AttributedProposal);
    } else {
      items = this.stepProposals(run, "live");
    }
    const r = await this.submit(run, items, "commit", extra);
    await this.yieldScenery(run).catch((err) => this.o.logger.warn("scenery yield failed", { jobId: job.jobId, err: String(err) }));
    const prior = run.st.preview?.operationIds ?? [];
    await this.ev(run, { type: "committed", fence: job.fence, revision: r.revision ?? run.host!.service.head.revision, operationIds: [...prior, ...r.operationIds].slice(0, 200) });
    await this.finish(run, r.revision);
  }

  /**
   * New builds clear the decoration layer under them: one small follow-up proposal computed on the
   * live world right after the job's own commit (retried on a concurrent scenery edit). Its inverse
   * joins the first build step's, so undoing the build brings the trees back.
   */
  private async yieldScenery(run: Run): Promise<void> {
    const job = run.job;
    const host = run.host!;
    const outs = Object.values(run.st.checkpoint.steps ?? {}).map((c) => c.output);
    const builds = outs.filter((o) => o.tool !== "decorate" && (o.adds.length > 0 || o.prefabAdds.length > 0));
    const roots = [...new Set(builds.flatMap((o) => o.rootIds))];
    if (roots.length === 0 || !host.service.state.entities[SCENERY_ROOT]) return;
    for (let tries = 0; tries < 4; tries++) {
      const w = await sceneryYield(host.service.disk, host.service.state, roots);
      if (!w || w.changes.length + w.adds.length === 0) return;
      const p = {
        schemaVersion: 1,
        operationId: opIdFor(job.jobId, "scenery", `yield-${tries}`),
        worldId: job.worldId,
        branchId: job.branchId,
        baseRevision: host.service.head.revision,
        label: "Cleared the scenery under the new build",
        jobId: job.jobId,
        groupId: run.st.groupId,
        reads: w.reads,
        changes: [...w.adds.map((e) => ({ op: "add", entity: e }) as Change), ...w.changes],
        actor: { userId: job.creatorId, role: run.role, via: "agent", jobId: job.jobId },
      } as AttributedProposal;
      const [res] = (await this.o.services.bus.submitProposals(job.worldId, job.branchId, [p], w.assets.map((a) => ({ kind: a.kind, bytes: a.bytes, expectedHash: a.hash })))) as OpResult[];
      if (res?.status === "committed" || res?.status === "duplicate") {
        builds[0]!.inverse.push(...w.inverse);
        await patchAgentState(this.o.db, job.jobId, { checkpoint: run.st.checkpoint }, job.fence).catch(() => undefined);
        return;
      }
      if (res?.status === "rateLimited") await sleep(Math.max(50, res.retryAfterMs), run.ctl.signal);
      else if (res?.status !== "conflict") return;
    }
  }

  /**
   * Submit step proposals in order (one per step, shared groupId), rebasing safe additions once
   * when the world moved on underneath them. Conflicts that cannot be rebased end the job in
   * `conflict` with the report.
   */
  private async submit(run: Run, items: ReturnType<AgentOrchestrator["stepProposals"]>, phase: "preview" | "commit", extra: AttributedProposal[] = []): Promise<{ operationIds: string[]; revision: number | null }> {
    const job = run.job;
    const disk = run.host!.service.disk;
    const operationIds: string[] = [];
    let revision: number | null = null;
    const queue: Array<{ proposal: AttributedProposal; assets: Array<{ hash: string; kind: CommitAsset["kind"] }>; out: StepOutput | null; stepId: string; rebase: number }> = [
      ...items.map((i) => ({ proposal: i.proposal, assets: i.assets, out: i.out, stepId: i.stepId, rebase: 0 })),
      ...extra.map((p) => ({ proposal: p, assets: [], out: null, stepId: "preview", rebase: 0 })),
    ];
    for (const item of queue) {
      let p = item.proposal;
      for (let tries = 0; ; tries++) {
        if (run.ctl.signal.aborted) throw new Stop(run.stop ?? "cancelled");
        // Late results are fenced: a lost lease never reaches the commit service.
        const hb = await heartbeatAgentJob(this.o.db, { jobId: job.jobId, workerId: run.leased.workerId, leaseToken: run.leased.leaseToken, ttlMs: this.ttl });
        if (!hb.ok || hb.fence !== job.fence) {
          run.stop ??= hb.status === "cancelled" ? "cancelled" : "leaseLost";
          throw new Stop(run.stop);
        }
        const assets: CommitAsset[] = [];
        for (const a of item.assets) assets.push({ kind: a.kind, bytes: await disk.getBlob(a.hash), expectedHash: a.hash });
        const [res] = (await this.o.services.bus.submitProposals(job.worldId, job.branchId, [p], assets)) as OpResult[];
        if (!res) throw new JobFailure("commitFailed", "The commit service returned nothing.", true);
        if (res.status === "committed" || res.status === "duplicate") {
          operationIds.push(res.operation.operationId);
          revision = res.revision;
          if (run.st.checkpoint.firstVisibleMs === undefined) {
            run.st.checkpoint.firstVisibleMs = Date.now() - job.timings.createdAt;
            await patchAgentState(this.o.db, job.jobId, { checkpoint: run.st.checkpoint }, job.fence);
            await this.publish(job, "visible", { ms: run.st.checkpoint.firstVisibleMs, operationId: res.operation.operationId, phase });
          }
          break;
        }
        if (res.status === "rateLimited" && tries < 30) {
          await sleep(Math.max(50, res.retryAfterMs), run.ctl.signal);
          continue;
        }
        if (res.status === "conflict") {
          const rebased = item.out && item.rebase === 0 ? this.rebase(run, p, item.out, res.report) : null;
          if (rebased) {
            item.rebase = 1;
            p = rebased;
            run.st.checkpoint.ops = { ...(run.st.checkpoint.ops ?? {}), [`${item.stepId}:${phase === "commit" ? "main" : "main"}`]: p.operationId };
            await patchAgentState(this.o.db, job.jobId, { checkpoint: run.st.checkpoint }, job.fence);
            await this.publish(job, "rebase", { stepId: item.stepId, operationId: p.operationId });
            continue;
          }
          // Relative edits ("make it bigger", "move it 2 m left") computed on a world someone else has
          // since changed: re-run the edit once on the latest state instead of asking anyone to choose.
          const redone = item.out && item.rebase === 0 && !rebased ? await this.rederive(run, item.stepId, p, res.report) : null;
          if (redone) {
            item.rebase = 1;
            item.out = redone.out;
            p = redone.proposal;
            run.st.checkpoint.ops = { ...(run.st.checkpoint.ops ?? {}), [`${item.stepId}:${phase === "commit" && run.st.preview ? "edit" : "main"}`]: p.operationId };
            await patchAgentState(this.o.db, job.jobId, { checkpoint: run.st.checkpoint }, job.fence);
            await this.publish(job, "rebase", { stepId: item.stepId, operationId: p.operationId, rederived: true });
            continue;
          }
          const pureAdds = items.every((i) => i.proposal.changes.every((c) => c.op === "add" || c.op === "terrain.edit" || (c.op === "set" && c.field === "pending")));
          const valueHit = [...res.report.changes, ...res.report.reads].some((x) => x.class === "conflict:value" || x.class === "conflict:deleted");
          const autoRebuild = phase === "commit" && operationIds.length === 0 && pureAdds && !valueHit && mayAutoRebuild({ kind: run.st.kind, retryCount: run.job.retryCount, maxRetries: run.job.maxRetries });
          // The conflict payload is only published when the job really stops for a decision; a safe
          // automatic rebuild must not leave the client holding a "two versions" report.
          if (!autoRebuild) await this.publish(job, "conflict", { stepId: item.stepId, report: res.report, committedOperationIds: operationIds });
          if (phase === "preview" && operationIds.length) {
            await this.discardGhosts(job, run.st, { operationIds, ghostIds: [], rootIds: items.flatMap((i) => i.out.rootIds), affected: [], bounds: null }, run.role).catch(() => undefined);
          }
          await this.ev(run, { type: "conflict", fence: job.fence });
          await this.statusChanged(run);
          // Safe automatic rebuild: nothing of ours is committed yet, every proposal only adds new
          // objects and nobody edited what we read. Re-run the plan's steps once on the latest world.
          if (autoRebuild) {
            const r2 = await applyJobEvent(this.o.db, { jobId: job.jobId, event: { type: "retry" } });
            if (r2.ok) {
              await patchAgentState(this.o.db, job.jobId, { checkpoint: {}, preview: null, waitingOn: null, resumable: false });
              await this.publish(r2.job, "rebuild", { reason: "spatial", stepId: item.stepId });
              this.pushStatus(r2.job, run.st.publicLabel);
              await addThreadMessage(this.o.db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "agent", body: "Someone built in the same spot while I was working, so I'm rebuilding around it.", jobId: job.jobId });
              this.kick();
              throw new Stop("parked");
            }
            await this.publish(job, "conflict", { stepId: item.stepId, report: res.report, committedOperationIds: operationIds });
          }
          await addThreadMessage(this.o.db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "agent", body: "Someone changed that part of the world while I was working, so I stopped. Retry to rebuild on the latest version.", jobId: job.jobId });
          throw new Stop("parked");
        }
        if (res.status === "invalid") {
          throw new JobFailure("proposalInvalid", `The change was rejected: ${res.errors.slice(0, 3).map((e) => ("message" in e ? (e as { message: string }).message : e.code)).join("; ")}`.slice(0, 480), false, { errors: res.errors.slice(0, 10) });
        }
        if (res.status === "fenced") {
          throw new JobFailure("worldBusy", "The world moved to another server while committing.", true);
        }
        throw new JobFailure("commitFailed", res.status === "failed" ? res.message.slice(0, 300) : "commit failed", true);
      }
    }
    return { operationIds, revision };
  }

  /**
   * Safe automatic rebase: pure additions whose footprint is still clear of everything other
   * players created since. Edits of existing objects are never rebased automatically.
   */
  private rebase(run: Run, p: AttributedProposal, out: StepOutput, report: ConflictReport): AttributedProposal | null {
    const onlyAdds = p.changes.every((c) => c.op === "add" || (c.op === "set" && c.field === "pending"));
    if (!onlyAdds) return null;
    const valueConflicts = [...report.changes, ...report.reads].some((a) => a.class === "conflict:value" || a.class === "conflict:deleted");
    if (valueConflicts) return null;
    const state: WorldState = run.host!.service.state;
    const bounds = out.anchor?.bounds;
    if (bounds) {
      const mine = new Set(Object.values(state.entities).filter((e) => e.author?.jobId === run.job.jobId).map((e) => e.id));
      for (const e of Object.values(state.entities)) {
        if (e.parent !== null || mine.has(e.id) || e.pending || e.tags.includes("decor")) continue;
        if (overlaps(worldBounds(state, e.id), bounds)) return null;
      }
    }
    return { ...p, baseRevision: run.host!.service.head.revision, operationId: `${p.operationId.replace(/-r\d+$/, "")}-r1` };
  }

  /**
   * Re-run a relative `editEntities` step (scale / scaleAxes / move by / turn by) once on the latest
   * world when the only conflicts are transform values someone else changed since the step ran.
   * Absolute edits (moveTo, colour, rename, delete) stay real conflicts.
   */
  private async rederive(run: Run, stepId: string, p: AttributedProposal, report: ConflictReport): Promise<{ proposal: AttributedProposal; out: StepOutput } | null> {
    const step = run.st.plan?.steps.find((s) => s.id === stepId);
    if (!step || step.tool !== "editEntities") return null;
    const hits = [...report.changes, ...report.reads].filter((a) => a.class.startsWith("conflict"));
    if (hits.length === 0 || hits.some((a) => a.class !== "conflict:value" || ("field" in a && a.field !== undefined && a.field !== "transform"))) return null;
    if (!p.changes.every((c) => c.op === "move")) return null;
    const cpStep = run.st.checkpoint.steps?.[stepId];
    const argsJson = run.st.checkpoint.args?.[stepId] ?? cpStep?.argsJson ?? step.argsJson;
    const parsed = parseArgs("editEntities", argsJson);
    if (!parsed.ok) return null;
    const edits = (parsed.value as { edits: Array<Record<string, unknown>> }).edits;
    if (edits.some((e) => e.moveTo !== undefined || e.colour !== undefined || e.rename !== undefined || e.delete)) return null;
    const outputs = new Map(Object.entries(run.st.checkpoint.steps ?? {}).filter(([id]) => id !== stepId).map(([id, c]) => [id, c.output] as const));
    const host = run.host!;
    const lastJob = await lastAppliedJob(this.o.db, { userId: run.job.creatorId, worldId: run.job.worldId, branchId: run.job.branchId, excludeJobId: run.job.jobId }).catch(() => null);
    let out: StepOutput;
    try {
      out = await (ACT_TOOL_DEFS.editEntities.execute as (a: unknown, c: ExecCtx) => Promise<StepOutput>)(parsed.value, {
        job: run.job,
        stepId,
        attempt: cpStep?.attempt ?? 0,
        view: this.view(run, outputs),
        head: host.service.head,
        disk: host.service.disk,
        workspaces: this.o.workspaces,
        prefabs: this.o.services.prefabs,
        assets: this.o.assets,
        behaviours: this.o.behaviours,
        outputs,
        signal: run.ctl.signal,
        deadlineAt: run.deadlineAt,
        lastJob: lastJob?.result ? { jobId: lastJob.jobId, roots: lastJob.result.roots, inverse: lastJob.result.inverse as Change[] } : null,
        referenceImage: run.st.options.referenceImage ?? null,
        progress: () => undefined,
      });
    } catch {
      return null; // the target is gone or the new scale is out of range: a real conflict.
    }
    if (!out.changes.every((c) => c.op === "move")) return null;
    if (cpStep) run.st.checkpoint.steps = { ...run.st.checkpoint.steps, [stepId]: { ...cpStep, output: out } };
    const proposal: AttributedProposal = { ...p, changes: out.changes, reads: out.reads, baseRevision: out.baseRevision, operationId: `${p.operationId.replace(/-r\d+$/, "")}-r1` };
    return { proposal, out };
  }

  private async finish(run: Run, revision: number | null): Promise<void> {
    const db = this.o.db;
    const job = run.job;
    const plan = run.st.plan!;
    const outs = Object.values(run.st.checkpoint.steps ?? {}).map((c) => c.output);
    const roots = [...new Set(outs.flatMap((o) => (o.adds.length || o.prefabAdds.length ? o.rootIds : [])))];
    const inverse = outs.flatMap((o) => o.inverse);
    const notes = [...outs.map((o) => o.note).filter((n): n is string => !!n), ...run.notes];
    // Each distinct repair reason once (the same fix retried twice is one note).
    for (const rp of run.st.planMeta?.repairs ?? []) if (rp.action === "retry" && rp.outcome !== "failed") notes.push(/^[a-z]/.test(rp.reason) ? `Along the way I ${rp.reason.replace(/\.$/, "")}.` : `Fix along the way: ${rp.reason.replace(/\.$/, "")}.`);
    const cleanNotes = uniqueLines(notes, 6);
    const summary = outs.map((o) => o.summary).filter(Boolean).join(" | ").slice(0, 1000);
    const bounds = this.resultBounds(run, outs, roots);
    const displaced = this.displacedAvatars(run, roots);
    const alt = outs.find((o) => o.check?.test === "alternatives" && o.check.reason === "started")?.check ?? null;
    const awaitingChoice = alt !== null;
    const result = { roots, inverse, summary, notes: cleanNotes, revision, firstVisibleMs: run.st.checkpoint.firstVisibleMs ?? null, planMeta: run.st.planMeta, bounds, displaced } as unknown as AgentJobState["result"];
    await patchAgentState(db, job.jobId, { result, waitingOn: null, planMeta: run.st.planMeta });
    // Undo marks the job it reverted.
    if (plan.steps.some((s) => s.tool === "undoLastJob")) {
      const last = await lastAppliedJob(db, { userId: job.creatorId, worldId: job.worldId, branchId: job.branchId, excludeJobId: job.jobId });
      if (last?.result) await patchAgentState(db, last.jobId, { result: { ...last.result, undone: true } as unknown as AgentJobState["result"] });
    }
    await this.statusChanged(run);
    const labels = outs.filter((o) => o.tool !== "simulate" && o.tool !== "requestAlternatives" && o.tool !== "renderPreview").map((o) => o.publicLabel);
    const n = Number(alt?.metrics["requested"]) || 0;
    const choice = awaitingChoice ? [`I'm making ${n > 1 ? `${n} options` : "options"} to compare: pick one, or discard them all.`] : [];
    await addThreadMessage(db, { worldId: job.worldId, branchId: job.branchId, ownerId: job.creatorId, authorKind: "agent", body: doneLine(labels, [...cleanNotes, ...choice]), jobId: job.jobId });
    if (displaced.length) {
      try {
        this.o.onAvatarsDisplaced?.(job.worldId, job.branchId, displaced, job.jobId);
      } catch (err) {
        this.o.logger.warn("avatar displacement hook failed", { err, jobId: job.jobId });
      }
    }
    await appendMemory(db, { userId: job.creatorId, worldId: job.worldId, branchId: job.branchId, line: `${new Date().toISOString().slice(0, 10)} asked "${job.prompt.slice(0, 80)}" -> ${plan.intent}: ${outs.map((o) => o.publicLabel).join(", ")}${roots.length ? ` (ids ${roots.slice(0, 4).join(", ")})` : ""}` });
    await this.publish(job, "done", { revision, roots, notes: cleanNotes, firstVisibleMs: run.st.checkpoint.firstVisibleMs ?? null, bounds, displaced, awaitingChoice });
  }

  /**
   * Avatars (with a user id) standing inside the solid parts of the committed build, each with a
   * safe standing spot nearby. Positions: live room avatars when the hook is wired, else the
   * selection's (requester = job creator; other avatars only when the client sent a user id).
   */
  private displacedAvatars(run: Run, roots: string[]): DisplacedAvatar[] {
    const st = run.host?.service.state;
    if (!st || roots.length === 0) return [];
    const solids = solidBoxesOf(st, roots.filter((id) => st.entities[id]));
    if (solids.length === 0) return [];
    const who = new Map<string, readonly number[]>();
    const sel = run.job.selection;
    if (sel.player) who.set(run.job.creatorId, sel.player.position);
    for (const a of sel.otherAvatars ?? []) if (a.userId) who.set(a.userId, a.position);
    for (const a of this.liveAvatars(run)) who.set(a.userId, a.position);
    const view = new WorldView(st, null);
    const obstacles = obstaclesFromWorld(st).map((o) => o.bounds);
    const out: DisplacedAvatar[] = [];
    for (const [userId, p] of who) {
      const inside = solids.some((b) => p[0]! > b.min[0] && p[0]! < b.max[0] && p[2]! > b.min[2] && p[2]! < b.max[2] && p[1]! < b.max[1] + 0.5);
      if (!inside) continue;
      const safe = findSafeSpawn(view.terrain.heightfield, [p[0]!, p[2]!], obstacles);
      if (safe) out.push({ userId, position: [Math.round(safe[0] * 100) / 100, Math.round(safe[1] * 100) / 100, Math.round(safe[2] * 100) / 100] });
    }
    return out.slice(0, 64);
  }

  /**
   * World bounds of what the job built: the solid parts of its committed roots (live state), else
   * the roots' whole boxes, else (pure edits / terrain) what its steps touched. The client frames
   * the result with it (P0-02).
   */
  private resultBounds(run: Run, outs: StepOutput[], roots: string[]): JobResultBounds | null {
    const st = run.host?.service.state;
    const present = st ? roots.filter((id) => st.entities[id]) : [];
    // Frame the solid build (walls, towers), not a long approach path or a moat trigger around it.
    const boxes: Array<{ min: readonly number[]; max: readonly number[] }> = st ? solidBoxesOf(st, present) : [];
    if (st && boxes.length === 0) for (const id of present) boxes.push(worldBounds(st, id));
    if (boxes.length === 0) for (const o of outs) if (o.anchor?.bounds) boxes.push(o.anchor.bounds);
    return jobResultBounds(boxes);
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

export function parseArgs(tool: PlanStep["tool"], argsJson: string): { ok: true; value: unknown } | { ok: false; error: string } {
  return parseActArgs(tool, argsJson);
}

export interface ClarificationCandidate {
  id: string;
  label: string;
  position: [number, number, number];
}

/**
 * Entities the clarifying question is about, for the client to highlight: the plan's
 * affectedEntityIds, then the player's selection; with neither, root entities near the aimed point
 * whose name / tags share a word with the prompt. Only entities that exist at the pinned revision.
 */
export function clarificationCandidates(view: WorldView, plan: Plan, job: JobRecord, max = 8): ClarificationCandidate[] {
  const st = view.state;
  const ids: string[] = [];
  const push = (id: string) => {
    if (st.entities[id] && !ids.includes(id) && ids.length < max) ids.push(id);
  };
  for (const id of plan.affectedEntityIds) push(id);
  for (const s of job.selection.selected) push(s.id);
  if (ids.length === 0) {
    const words = new Set((job.prompt.toLowerCase().match(/[a-z]{3,}/g) ?? []).map((w) => w.replace(/s$/, "")));
    const at = job.selection.hit?.point ?? job.selection.player?.position ?? null;
    if (at && words.size) {
      for (const id of view.nearby([at[0]!, at[1]!, at[2]!], 60, 60)) {
        const e = st.entities[id]!;
        if (e.parent !== null) continue;
        const hay = [e.name, e.type, ...e.tags].join(" ").toLowerCase().match(/[a-z]{3,}/g) ?? [];
        if (hay.some((w) => words.has(w.replace(/s$/, "")))) push(id);
      }
    }
  }
  return ids.map((id) => {
    const c = view.entityCentre(id);
    return { id, label: (st.entities[id]!.name || st.entities[id]!.type).slice(0, 80), position: [Math.round(c[0] * 100) / 100, Math.round(c[1] * 100) / 100, Math.round(c[2] * 100) / 100] };
  });
}

/** Server-side plan validation (structure, DAG, typed arguments, permissions). */
export function validatePlan(plan: Plan, role: Role, opts: { textTo3D?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (plan.steps.length > 24) errors.push(`too many steps (${plan.steps.length} > 24)`);
  const ids = new Set<string>();
  for (const s of plan.steps) {
    if (!STEP_ID_RE.test(s.id)) errors.push(`bad step id '${s.id}'`);
    if (ids.has(s.id)) errors.push(`duplicate step id '${s.id}'`);
    ids.add(s.id);
    if (!(ACT_TOOLS as readonly string[]).includes(s.tool)) errors.push(`unknown tool ${s.tool}`);
  }
  for (const s of plan.steps) {
    for (const d of s.dependsOn) if (!ids.has(d)) errors.push(`step ${s.id} depends on unknown step '${d}'`);
    const a = parseArgs(s.tool, s.argsJson);
    if (!a.ok) errors.push(`step ${s.id} (${s.tool}): ${a.error}`);
    if (ACT_TOOL_DEFS[s.tool]?.costly && !can(role, "costlyOperation")) errors.push(`step ${s.id}: ${s.tool} needs the costlyOperation permission`);
    // Text-to-3D without a provider can only fail at run time: send the planner to composeShapes now.
    if (opts.textTo3D === false && s.tool === "generateModel" && a.ok && !(a.value as { referenceImage?: unknown; rideable?: boolean }).referenceImage && !(a.value as { rideable?: boolean }).rideable) {
      errors.push(`step ${s.id}: generateModel is unavailable (no text-to-3D provider is configured); model the object from primitives with composeShapes instead`);
    }
  }
  // Cycle check.
  const state = new Map<string, number>();
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const visit = (id: string): boolean => {
    const v = state.get(id);
    if (v === 1) return false;
    if (v === 2) return true;
    state.set(id, 1);
    for (const d of byId.get(id)?.dependsOn ?? []) if (byId.has(d) && !visit(d)) return false;
    state.set(id, 2);
    return true;
  };
  for (const s of plan.steps) if (!visit(s.id)) {
    errors.push("steps depend on each other in a cycle");
    break;
  }
  if (plan.steps.length === 0 && !plan.clarification) errors.push("no steps and no clarification");
  return errors;
}

/** Simple, selection-scoped edits take the fast path (cheaper model, low effort). */
export function isSimpleEdit(prompt: string, selected: number): boolean {
  if (selected === 0) return false;
  const p = prompt.toLowerCase();
  if (/\b(build|create|add|place|plant|put|generate|make an?|make some)\b/.test(p)) return false;
  return /\b(paint|colou?r|red|blue|green|yellow|purple|orange|white|black|pink|gold|bigger|larger|smaller|wider|narrower|taller|shorter|thinner|thicker|longer|flatter|resize|stretch|twice|half|delete|remove|rotate|turn|rename|undo)\b/.test(p) && p.length < 200;
}

/** Prompt-free public label (templates from the plan's tools, never prompt or model text). */
export function publicLabelFor(plan: Plan): string {
  const main = plan.steps.filter((s) => s.tool !== "simulate" && s.tool !== "renderPreview");
  if (main.length === 0) return plan.intent === "clarify" ? "Waiting for an answer" : "Agent is working";
  const first = main[0]!;
  const parsed = parseArgs(first.tool, first.argsJson);
  const def = ACT_TOOL_DEFS[first.tool] as unknown as { publicLabel(a: unknown): string };
  const label = parsed.ok ? def.publicLabel(parsed.value) : "Agent is working";
  return main.length > 1 ? `${label} and ${main.length - 1} more` : label;
}
