/**
 * One agent controller per shared-world session: submits prompts with a frozen selection, follows
 * the user's own jobs live (private room `job.progress` + the SSE events endpoint, resumed with
 * `after=` after a refresh), mirrors everyone's prompt-free job summaries from the room state, and
 * shares the user's running work area through presence. React reads it through `store`.
 */
import { createId, worldBounds, type JobStatus, type JobStep, type Role, type SelectionContext } from "@buildparty/protocol";
import type { Target } from "../engine/targets";
import type { WorldView } from "../engine/worldView";
import type { PublicConfig } from "../lib/api";
import { AI_NOT_SET_UP, provenanceOf } from "../lib/provenance";
import { announce } from "../lib/announcer";
import { createStore, type Store } from "../lib/store";
import { toast } from "../ui/primitives";
import type { NetSession } from "../net/session";
import { AgentApi, AgentApiError, REFERENCE_IMAGE_MAX, REFERENCE_IMAGE_TYPES, refusalCopy } from "./api";
import { boxCentre, freezeForSubmit, sanitiseBox, targetArea, unionBoxes } from "./freeze";
import { ACTIVE, type JobModel, RUNNING, applyEvent, serverCandidates, applyProgress, applySummary, applyView, currentLabel, emptyModel, labelSource, noteShown, uiState } from "./model";
import type { AgentEvent, AgentUsage, Box, JobProvider, JobSummary, OwnJob, PublicJob, ReferenceImage, SubmitRequest, ThreadMessage } from "./types";
import { branchingApi, highCostEstimateOf } from "../branching/api"; // branching: high-cost confirmation, alternatives
import { askHighCost, DECLINED_COPY } from "../branching/highCost";
import { frameBuild } from "./frameResult";
import { describeFailure, failureEstimate } from "./failureCopy";
import type { HighCostEstimate } from "../branching/api";
import { effectiveReducedMotion, settingsStore } from "../lib/settings";
import { wantsDetailedModels } from "../lib/detailedModels";

export interface PendingPrompt {
  id: string;
  text: string;
  chips: string[];
  at: number;
  jobId: string;
  state: "sending" | "refused";
  reason?: string;
}

export interface AgentNotice {
  kind: "refused" | "info";
  text: string;
  at: number;
  /** Retry the same request (same job id: the server de-duplicates). */
  retry?: () => void;
}

export interface WorkArea {
  id: string;
  jobId: string | null;
  userId: string;
  mine: boolean;
  name: string;
  slot: number;
  colour: string;
  label: string;
  box: Box;
  running: boolean;
}

export interface AgentState {
  ready: boolean;
  jobs: Record<string, JobModel>;
  thread: ThreadMessage[];
  pending: PendingPrompt[];
  notice: AgentNotice | null;
  usage: AgentUsage | null;
  /** Provider refused submissions as not configured (sticky until a submission succeeds). */
  providerMissing: boolean;
  previewFirst: boolean;
  history: string[];
  /** "Let me point": the next selected object answers this job's question. */
  pointingFor: string | null;
  /** Adjust: the prompt bar is sending a change for this preview. */
  adjusting: { jobId: string; label: string } | null;
  /** Job whose card is expanded in the world layer. */
  openCard: string | null;
}

const PROMPT_ROLES: readonly Role[] = ["owner", "builder"];

type RoomJobs = { forEach(fn: (j: { jobId: string; creatorId: string; status: string; progress: number; label: string }, key: string) => void): void };

export class AgentController {
  readonly api: AgentApi;
  readonly store: Store<AgentState>;
  private readonly offs: (() => void)[] = [];
  private readonly streams = new Map<string, () => void>();
  private readonly selections = new Map<string, Readonly<SelectionContext>>();
  private readonly requests = new Map<string, SubmitRequest>();
  private poll: ReturnType<typeof setInterval> | null = null;
  private threadTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private lastSummaries = "";
  private lastArea = "";
  private lastCandidates = "";
  /** Set by the My agent transcript while it is on screen (its job cards carry the news). */
  transcriptVisible = false;
  private lastAltPoll = 0;

  constructor(
    readonly net: NetSession,
    readonly view: WorldView,
    readonly config: PublicConfig | null,
    readonly me: string,
    api?: AgentApi,
  ) {
    this.api = api ?? new AgentApi(net.worldId);
    this.store = createStore<AgentState>({
      ready: false,
      jobs: {},
      thread: [],
      pending: [],
      notice: null,
      usage: null,
      providerMissing: false,
      previewFirst: false,
      history: [],
      pointingFor: null,
      adjusting: null,
      openCard: null,
    });
    this.offs.push(net.onRoomMessage((type, payload) => this.onRoomMessage(type, payload)));
    this.offs.push(net.onDispose(() => this.dispose()));
    this.offs.push(
      view.events.on("selection", ({ ids }) => {
        const jobId = this.store.get().pointingFor;
        if (jobId && ids.length === 1) {
          const e = this.net.world.worldState.entities[ids[0]!];
          if (e) {
            this.set((s) => ({ ...s, pointingFor: null }));
            void this.answer(jobId, `The ${e.name}`, ids[0]);
          }
        }
      }),
    );
    this.poll = setInterval(() => this.tick(), 600);
    void this.init();
  }

  // ------------------------------------------------------------------------------------- state

  private set(fn: (s: AgentState) => AgentState): void {
    if (!this.disposed) this.store.set(fn);
  }

  private upsert(jobId: string, creatorId: string, fn: (m: JobModel) => JobModel): void {
    this.set((s) => {
      const prev = s.jobs[jobId] ?? emptyModel(jobId, creatorId, creatorId === this.me);
      const next = fn(prev);
      if (next === prev) return s;
      // Record the server-provided label this job now shows (honesty audit for tests).
      const shown = labelSource(next) === "status" ? next : noteShown(next, currentLabel(next));
      return { ...s, jobs: { ...s.jobs, [jobId]: shown } };
    });
  }

  get role(): Role {
    return this.net.role.get();
  }

  canPrompt(): boolean {
    return PROMPT_ROLES.includes(this.role) && !this.store.get().providerMissing && this.aiConfigured();
  }

  /** The server says its AI provider can run (`GET /api/config/public` `ai.configured`). */
  aiConfigured(): boolean {
    return provenanceOf(this.config)?.aiConfigured ?? true;
  }

  /** Why the prompt bar is disabled (null when it is not). */
  disabledReason(): string | null {
    if (!PROMPT_ROLES.includes(this.role)) return this.role === "spectator" ? "You're watching, so you can't ask an agent to build. Ask the owner to let you in." : "You can play here, but only builders can ask an agent to change the world. Ask the owner if you want to build.";
    if (!this.aiConfigured() || this.store.get().providerMissing) return AI_NOT_SET_UP;
    return null;
  }

  myJobs(): JobModel[] {
    return Object.values(this.store.get().jobs)
      .filter((j) => j.mine)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  selectionOf(jobId: string): Readonly<SelectionContext> | null {
    return this.store.get().jobs[jobId]?.own?.selection ?? this.selections.get(jobId) ?? null;
  }

  // -------------------------------------------------------------------------------------- init

  private async init(): Promise<void> {
    try {
      const [mine, all] = await Promise.all([this.api.list({ mine: true, limit: 50 }), this.api.list({ limit: 50 })]);
      for (const j of all) this.upsert(j.jobId, j.creatorId, (m) => applyView(m, j));
      for (const j of mine) this.upsert(j.jobId, j.creatorId, (m) => applyView(m, j));
      // Step history (work labels) survives a refresh: only the job detail carries it, so hydrate
      // my most recent jobs from it (the list view has no workLabels).
      await Promise.all(mine.slice(0, 12).map((j) => this.refreshJob(j.jobId)));
      // Reconnect to my running jobs: replay their events, then follow live from the last id.
      for (const j of mine) if (ACTIVE.includes(j.status) || j.status === "failed" || j.status === "conflict") await this.follow(j.jobId);
    } catch (e) {
      if (!(e instanceof AgentApiError && e.kind === "forbidden")) console.warn("agent: could not list jobs", e);
    }
    await Promise.all([this.refreshThread(), this.refreshUsage()]);
    this.set((s) => ({ ...s, ready: true, history: s.thread.filter((m) => m.author === "user").map((m) => m.body).slice(-50) }));
  }

  async refreshThread(): Promise<void> {
    try {
      const thread = await this.api.thread(100);
      this.set((s) => ({ ...s, thread, pending: s.pending.filter((p) => p.state === "refused" || !thread.some((m) => m.jobId === p.jobId && m.author === "user")) }));
    } catch {
      /* spectators and offline: keep what we have */
    }
  }

  private threadSoon(): void {
    if (this.threadTimer) clearTimeout(this.threadTimer);
    this.threadTimer = setTimeout(() => void this.refreshThread(), 250);
  }

  async refreshUsage(): Promise<void> {
    try {
      const usage = await this.api.usage();
      this.set((s) => ({ ...s, usage }));
    } catch {
      /* not fatal */
    }
  }

  // ----------------------------------------------------------------------------------- following

  /** Replay a job's persisted events and follow it live over SSE. */
  private async follow(jobId: string): Promise<void> {
    if (this.streams.has(jobId) || this.disposed) return;
    this.streams.set(jobId, () => undefined);
    try {
      const evs = await this.api.events(jobId, this.store.get().jobs[jobId]?.lastEventId ?? 0);
      for (const e of evs) this.onEvent(e);
    } catch {
      /* the stream below replays too */
    }
    if (this.disposed) return;
    const after = this.store.get().jobs[jobId]?.lastEventId ?? 0;
    const close = this.api.stream(
      jobId,
      after,
      (e) => this.onEvent(e),
      () => {
        // The stream gave up (closed by the server or refused): reopen it with `after=` the last
        // persisted event id we hold, so nothing is replayed twice and nothing is missed.
        this.streams.delete(jobId);
        // Reconnect while the job can still change (resume after the last event we have).
        setTimeout(() => {
          const m = this.store.get().jobs[jobId];
          if (!this.disposed && m && ACTIVE.includes(m.status)) void this.refreshJob(jobId).then(() => this.follow(jobId));
        }, 1500);
      },
      // The browser reconnected by itself (sending Last-Event-ID): pick up state that has no event.
      () => void this.refreshJob(jobId),
    );
    this.streams.set(jobId, close);
  }

  private unfollow(jobId: string): void {
    this.streams.get(jobId)?.();
    this.streams.delete(jobId);
  }

  async refreshJob(jobId: string): Promise<void> {
    try {
      const j = await this.api.job(jobId);
      this.upsert(jobId, j.creatorId, (m) => applyView(m, j));
    } catch {
      /* ignore */
    }
  }

  private onEvent(e: AgentEvent): void {
    const prev = this.store.get().jobs[e.jobId];
    this.upsert(e.jobId, prev?.creatorId ?? this.me, (m) => applyEvent(m, e));
    const m = this.store.get().jobs[e.jobId]!;
    switch (e.kind) {
      case "plan":
      case "clarification":
      case "done":
      case "preview":
        this.threadSoon();
        break;
      case "status":
        if (m.status === "failed" || m.status === "cancelled" || m.status === "applied") this.threadSoon();
        break;
      default:
        break;
    }
    // Replayed history (after a refresh) is not news: no announcements or toasts for it.
    const fresh = !e.at || Date.now() - Date.parse(e.at) < 15_000;
    if (!fresh) return;
    if (e.kind === "clarification") announce(`Your agent has a question: ${m.question ?? ""}`, true);
    if (e.kind === "preview") announce(`Preview ready: ${m.label.toLowerCase()}. Apply, Adjust or Cancel.`, true);
    if (e.kind === "done") {
      // Learn the job's real label first: a fast job can finish before its steps reached us.
      void this.refreshJob(e.jobId)
        .catch(() => undefined)
        .then(() => {
          const label = this.store.get().jobs[e.jobId]?.label ?? m.label;
          const what = label === emptyModel("", "", true).label ? "" : `: ${label}`;
          announce(`Done${what}.`);
          // The open transcript already shows this job's card: no toast on top of it (review P1-06).
          if (!this.transcriptVisible) toast(`Your agent finished${what}.`, { label: "Show me", run: () => this.focus(e.jobId) }, 8000);
          // Frame the new build so the camera never ends up inside it (review P0-02).
          this.frameWhenVisible(e.jobId);
        });
      // The room moved my avatar out of the new build (server `displaced`): say why the view jumped.
      if (m.done?.displaced.some((d) => d.userId === this.me)) announce("You were moved out of the way of the new build.");
      void this.refreshUsage();
    }
    if (!ACTIVE.includes(m.status))
      setTimeout(() => {
        const now = this.store.get().jobs[e.jobId];
        if (now && !ACTIVE.includes(now.status)) this.unfollow(e.jobId);
      }, 500);
  }

  private onRoomMessage(type: string, payload: unknown): void {
    if (type !== "job.progress") return;
    const p = payload as { jobId: string; creatorId: string; status: JobStatus; progress: number; steps: JobStep[]; error?: { code: string; message: string; retryable: boolean }; operationIds: string[] };
    if (!p?.jobId) return;
    const before = this.store.get().jobs[p.jobId];
    this.upsert(p.jobId, p.creatorId, (m) => applyProgress(m, p));
    const after = this.store.get().jobs[p.jobId]!;
    if (!before || before.status !== after.status) {
      if (after.status === "failed") announce(`Your agent couldn't finish ${after.label.toLowerCase()}.`);
      // A retried / resumed job: follow it again (and pick up the job view: plan, preview...).
      if (ACTIVE.includes(after.status) && !this.streams.has(p.jobId)) void this.follow(p.jobId);
      if (!before) void this.refreshJob(p.jobId);
    }
  }

  // ---------------------------------------------------------------------------------- room tick

  /** Everyone's job summaries (room state), the shared work area and clarification candidates. */
  private tick(): void {
    if (this.disposed) return;
    const room = this.net.conn.room;
    const jobs = (room?.state as { jobs?: RoomJobs } | undefined)?.jobs;
    const list: JobSummary[] = [];
    jobs?.forEach((j) => list.push({ jobId: j.jobId, creatorId: j.creatorId, status: j.status, progress: j.progress, label: j.label }));
    const key = JSON.stringify(list);
    if (key !== this.lastSummaries) {
      this.lastSummaries = key;
      for (const s of list) this.upsert(s.jobId, s.creatorId, (m) => applySummary(m, s));
    }
    // Share where my agent is working (bounds only; never the prompt).
    const area = this.myWorkArea();
    const ak = JSON.stringify(area);
    if (ak !== this.lastArea) {
      this.lastArea = ak;
      this.net.setWorkArea(area);
    }
    // Alternatives a job started stay "Waiting for your pick" until the set is chosen or discarded.
    const now = Date.now();
    if (now - this.lastAltPoll > 3000) {
      this.lastAltPoll = now;
      for (const j of this.myJobs()) {
        const alt = j.alternatives;
        if (!alt || alt.status !== "open") continue;
        void branchingApi
          .alternativeSet(alt.setId)
          .then((set) => {
            const status = set.status === "chosen" ? "chosen" : set.status === "discarded" ? "discarded" : set.status === "failed" ? "failed" : "open";
            if (status !== "open") this.upsert(j.jobId, j.creatorId, (x) => (x.alternatives ? { ...x, alternatives: { ...x.alternatives, status, count: set.variants.length || x.alternatives.count } } : x));
            else if (set.variants.length && set.variants.length !== alt.count) this.upsert(j.jobId, j.creatorId, (x) => (x.alternatives ? { ...x, alternatives: { ...x.alternatives, count: set.variants.length } } : x));
          })
          .catch(() => undefined);
      }
    }
    const cands = this.candidateHighlights();
    const ck = JSON.stringify(cands);
    if (ck !== this.lastCandidates) {
      this.lastCandidates = ck;
      this.net.setExtraSelections(cands.length ? [{ userId: "agent-candidates", colour: "#FFFFFF", ids: cands }] : []);
    }
  }

  entityBox(id: string): Box | null {
    try {
      const b = worldBounds(this.net.world.worldState, id);
      return { min: [...b.min], max: [...b.max] };
    } catch {
      return null;
    }
  }

  /**
   * The area a job works in: reported bounds first (preview, the server's resolved placement, focus),
   * else derived from its frozen selection (in front of the avatar, never on it).
   */
  jobArea(m: JobModel): Box | null {
    if (m.preview?.bounds) return m.preview.bounds;
    if (m.placement) return m.placement;
    if (m.focus) return m.focus;
    const sel = this.selectionOf(m.jobId);
    return sel ? targetArea(sel, (id) => this.entityBox(id)) : null;
  }

  /**
   * Result bounds for "Show me": the server's `bounds` of the applied result (solid parts only),
   * else the roots it made as the local world has them, else the last reported bounds.
   */
  resultBox(m: JobModel): Box | null {
    if (m.done?.bounds) return { min: [...m.done.bounds.min], max: [...m.done.bounds.max] };
    const ids = m.done?.roots?.length ? m.done.roots : m.focusIds;
    const boxes = ids.map((id) => this.entityBox(id)).filter((b): b is Box => !!b);
    return unionBoxes(boxes) ?? m.focus ?? this.jobArea(m);
  }

  private myWorkArea(): { min: [number, number, number]; max: [number, number, number] } | null {
    const running = this.myJobs().filter((j) => RUNNING.includes(j.status) || j.status === "preview");
    const boxes = running.map((j) => this.jobArea(j)).filter((b): b is Box => !!b);
    return sanitiseBox(unionBoxes(boxes));
  }

  /** Work areas to draw: mine from my jobs, others' from presence + their room summaries. */
  workAreas(): WorkArea[] {
    const out: WorkArea[] = [];
    const meRow = this.net.personOf(this.me);
    for (const j of this.myJobs()) {
      if (!(RUNNING.includes(j.status) || j.status === "preview")) continue;
      // A question has one status line (the feed) and its candidate tags; no area label too.
      if (uiState(j) === "needs-input") continue;
      const box = this.jobArea(j);
      if (!box) continue;
      out.push({ id: `mine-${j.jobId}`, jobId: j.jobId, userId: this.me, mine: true, name: "Your agent", slot: meRow.slot, colour: `var(--player-${meRow.slot})`, label: uiState(j) === "needs-input" ? j.label : currentLabel(j), box, running: RUNNING.includes(j.status) });
    }
    const jobs = Object.values(this.store.get().jobs);
    for (const { userId, area } of this.net.remoteWorkAreas()) {
      const theirs = jobs.filter((j) => j.creatorId === userId && (RUNNING.includes(j.status) || j.status === "preview")).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!theirs) continue;
      const who = this.net.personOf(userId);
      out.push({ id: `user-${userId}`, jobId: theirs.jobId, userId, mine: false, name: `${who.name}'s agent`, slot: who.slot, colour: `var(--player-${who.slot})`, label: theirs.label, box: { min: area.min, max: area.max }, running: RUNNING.includes(theirs.status) });
    }
    return out;
  }

  /**
   * What the open question could mean, numbered in the world: the server's `clarification.candidates`
   * when it sent them; otherwise a client-side guess (the job's own targets, then the nearest named
   * things around its target), marked `guess`.
   */
  candidates(jobId: string): { id: string; name: string; position: [number, number, number] | null; guess: boolean }[] {
    const m = this.store.get().jobs[jobId];
    if (!m) return [];
    const st = this.net.world.worldState;
    if (m.candidates?.length) return serverCandidates(m.candidates, (id) => (st.entities[id] ? { name: st.entities[id]!.name } : null));
    const sel = this.selectionOf(jobId);
    const own = (sel?.selected ?? []).map((s) => s.id).filter((id) => st.entities[id]);
    const area = this.jobArea(m);
    const c = area ? boxCentre(area) : (sel?.player?.position ?? null);
    const near = c
      ? Object.values(st.entities)
          .filter((e) => !e.parent && !e.pending && !e.tags.includes("hidden") && !own.includes(e.id) && e.type !== "terrainFeature" && e.type !== "marker" && e.type !== "spawn")
          .map((e) => {
            const b = this.entityBox(e.id);
            const p = b ? boxCentre(b) : e.transform.position;
            return { id: e.id, d: Math.hypot(p[0] - c[0]!, p[2] - c[2]!) };
          })
          .filter((x) => x.d < 60)
          .sort((a, b) => a.d - b.d)
          .map((x) => x.id)
      : [];
    return [...own, ...near].slice(0, 3).map((id) => ({ id, name: st.entities[id]?.name ?? "Something", position: null, guess: true }));
  }

  private candidateHighlights(): string[] {
    const open = this.myJobs().find((j) => uiState(j) === "needs-input");
    return open ? this.candidates(open.jobId).map((c) => c.id) : [];
  }

  // ------------------------------------------------------------------------------------- actions

  setPreviewFirst(on: boolean): void {
    this.set((s) => ({ ...s, previewFirst: on }));
  }

  dismissNotice(): void {
    this.set((s) => ({ ...s, notice: null }));
  }

  setOpenCard(jobId: string | null): void {
    this.set((s) => ({ ...s, openCard: jobId }));
  }

  /**
   * Reference images go to the model-generation provider: only offered when the server's asset
   * provider is live (Meshy), never for procedural / fixture assets.
   */
  referenceImagesEnabled(): boolean {
    return this.config?.provenance.assets?.mode === "live";
  }

  /** Upload a reference image for the next prompt (raw bytes; size and type checked first). */
  async uploadReferenceImage(file: File): Promise<ReferenceImage> {
    if (!(REFERENCE_IMAGE_TYPES as readonly string[]).includes(file.type)) throw new AgentApiError("invalid", "unsupported type", 415, null, null, null, null);
    if (file.size > REFERENCE_IMAGE_MAX) throw new AgentApiError("invalid", "too large", 413, null, null, null, null);
    return this.api.uploadReferenceImage(this.net.world.context().branchId, file);
  }

  /** Submit a prompt with the selection frozen NOW. Returns the job id, or null if refused. */
  async submit(text: string, targets: readonly Target[], opts: { groupId?: string; selection?: Readonly<SelectionContext>; referenceImage?: string } = {}): Promise<string | null> {
    const prompt = text.trim();
    if (!prompt) return null;
    const why = this.disabledReason();
    if (why) {
      this.set((s) => ({ ...s, notice: { kind: "refused", text: why, at: Date.now() } }));
      announce(why);
      return null;
    }
    const adjusting = this.store.get().adjusting;
    if (adjusting) return this.adjust(adjusting.jobId, prompt);
    const selection = opts.selection ?? freezeForSubmit(this.view.captureSelectionContext(), targets);
    const ctx = this.net.world.context();
    const jobId = createId("job");
    const req: SubmitRequest = {
      jobId,
      branchId: ctx.branchId,
      baseRevision: ctx.baseRevision,
      prompt,
      selection: selection as SelectionContext,
      ...(this.store.get().previewFirst ? { preview: true } : {}),
      ...(opts.groupId ? { groupId: opts.groupId } : {}),
      ...(opts.referenceImage ? { referenceImage: opts.referenceImage } : {}),
      ...(this.store.get().usage?.detailedModels && wantsDetailedModels(this.me) ? { detailedModels: true } : {}),
    };
    this.selections.set(jobId, selection);
    this.requests.set(jobId, req);
    const chips = targets.map((t) => t.label);
    // Acknowledge at once (spec 4.7): the message, a "thinking" row and the work-area wash.
    this.set((s) => ({ ...s, notice: null, pending: [...s.pending, { id: `p-${jobId}`, text: prompt, chips, at: Date.now(), jobId, state: "sending" }], history: [...s.history.filter((h) => h !== prompt), prompt].slice(-50) }));
    this.upsert(jobId, this.me, (m) => ({ ...m, provider: m.provider }));
    return this.send(req);
  }

  private async send(req: SubmitRequest): Promise<string | null> {
    try {
      const r = await this.api.submit(req);
      this.upsert(req.jobId, this.me, (m) => applyView(m, r.job));
      this.set((s) => ({ ...s, providerMissing: false }));
      void this.follow(req.jobId);
      this.threadSoon();
      announce("Sent to your agent.");
      return req.jobId;
    } catch (e) {
      const err = e instanceof AgentApiError ? e : new AgentApiError("server", String(e), null, null, null, null, null);
      // branching: high-cost confirmation (402) -> ask with the server's estimate, resend confirmed.
      const estimate = (req as { confirmHighCost?: boolean }).confirmHighCost ? null : highCostEstimateOf(err);
      const declined = estimate ? !(await askHighCost(estimate, req.prompt)) : false;
      if (estimate && !declined) {
        const confirmed = { ...req, confirmHighCost: true } as SubmitRequest;
        this.requests.set(req.jobId, confirmed);
        return this.send(confirmed);
      }
      const text = declined ? DECLINED_COPY : refusalCopy(err);
      this.set((s) => {
        const { [req.jobId]: _gone, ...jobs } = s.jobs;
        return {
          ...s,
          jobs,
          providerMissing: s.providerMissing || err.kind === "notConfigured",
          pending: s.pending.map((p) => (p.jobId === req.jobId ? { ...p, state: "refused" as const, reason: text } : p)),
          notice: { kind: "refused", text, at: Date.now(), ...(err.kind === "offline" || err.kind === "server" ? { retry: () => void this.resend(req.jobId) } : {}) },
        };
      });
      announce(text, true);
      return null;
    }
  }

  /** Same request, same job id: a duplicate on the server just returns the existing job. */
  private async resend(jobId: string): Promise<void> {
    const req = this.requests.get(jobId);
    if (!req) return;
    this.set((s) => ({ ...s, notice: null, pending: s.pending.map((p) => (p.jobId === jobId ? { ...p, state: "sending" as const } : p)) }));
    await this.send(req);
  }

  async cancel(jobId: string): Promise<void> {
    const m = this.store.get().jobs[jobId];
    if (!m) return;
    if (m.status === "preview") return this.decide(jobId, "cancel");
    this.upsert(jobId, m.creatorId, (x) => ({ ...x, stopping: true }));
    try {
      const j = await this.api.cancel(jobId);
      this.upsert(jobId, m.creatorId, (x) => ({ ...applyView(x, j), stopping: false }));
      announce("Cancelled.");
    } catch (e) {
      this.upsert(jobId, m.creatorId, (x) => ({ ...x, stopping: false }));
      this.refused(e);
      void this.refreshJob(jobId);
    }
  }

  /**
   * Retry: retryable failures and conflicts rerun on the server (same job, same targets); anything
   * else runs again as a new job with the same prompt and the same frozen selection.
   */
  async retry(jobId: string): Promise<string | null> {
    const m = this.store.get().jobs[jobId];
    if (!m) return null;
    // The plan stopped at the high-cost gate: show the estimate, then rerun it confirmed (same job).
    if (m.status === "failed" && m.error && describeFailure(m.error).action === "confirmCost") return this.retryConfirmed(m);
    const retryable = m.status === "conflict" || (m.status === "failed" && m.error?.retryable === true && (m.own ? m.own.retryCount < m.own.maxRetries : true));
    if (retryable) {
      try {
        const j = await this.api.retry(jobId);
        this.upsert(jobId, m.creatorId, (x) => applyView(applyProgress(x, { status: j.status, progress: j.progress, steps: j.steps, operationIds: j.operationIds }), j));
        void this.follow(jobId);
        announce("Trying again.");
        return jobId;
      } catch (e) {
        if (!(e instanceof AgentApiError && e.kind === "conflict")) {
          this.refused(e);
          return null;
        }
      }
    }
    const own = m.own ?? (await this.api.job(jobId).catch(() => null));
    if (!own || !("prompt" in own)) return null;
    const next = await this.submit((own as OwnJob).prompt, [], { selection: (own as OwnJob).selection, ...((own as OwnJob).groupId ? { groupId: (own as OwnJob).groupId! } : {}) });
    if (next) this.upsert(jobId, m.creatorId, (x) => ({ ...x, retriedAs: next }));
    return next;
  }

  /** Retry a job that failed with highCostConfirmationRequired, after the player confirms the cost. */
  private async retryConfirmed(m: JobModel): Promise<string | null> {
    // The `highCost` event's estimate, else the error's `details.estimate` (same shape as the 402's).
    const est = failureEstimate(m.error, m.highCost);
    const estimate: HighCostEstimate = { ...(est ?? {}), generations: est?.generations || 0, estimatedUsd: est?.estimatedUsd || 0 };
    const what = m.own?.prompt ?? m.label;
    if (!(await askHighCost(estimate, what))) {
      this.set((s) => ({ ...s, notice: { kind: "info", text: DECLINED_COPY, at: Date.now() } }));
      announce(DECLINED_COPY);
      return null;
    }
    try {
      const j = await this.api.retry(m.jobId, { confirmHighCost: true });
      this.upsert(m.jobId, m.creatorId, (x) => ({ ...applyView(applyProgress(x, { status: j.status, progress: j.progress, steps: j.steps, operationIds: j.operationIds }), j), highCost: null }));
      void this.follow(m.jobId);
      announce("Going ahead.");
      return m.jobId;
    } catch (e) {
      this.refused(e);
      void this.refreshJob(m.jobId);
      return null;
    }
  }

  async answer(jobId: string, text: string, entityId?: string): Promise<void> {
    const m = this.store.get().jobs[jobId];
    if (!m || !text.trim()) return;
    this.upsert(jobId, m.creatorId, (x) => ({ ...x, answered: true }));
    try {
      const j = await this.api.answer(jobId, text.trim());
      this.upsert(jobId, m.creatorId, (x) => applyView(x, j));
      if (entityId) this.view.clearTargets();
      this.threadSoon();
      announce("Answer sent.");
    } catch (e) {
      this.upsert(jobId, m.creatorId, (x) => ({ ...x, answered: false }));
      this.refused(e);
    }
  }

  startPointing(jobId: string): void {
    this.view.setTool("select");
    this.view.select([]);
    this.set((s) => ({ ...s, pointingFor: jobId }));
    announce("Click the thing you mean.");
  }

  async decide(jobId: string, decision: "apply" | "cancel"): Promise<void> {
    const m = this.store.get().jobs[jobId];
    if (!m) return;
    try {
      const r = await this.api.decision(jobId, decision);
      this.upsert(jobId, m.creatorId, (x) => applyView(x, r.job));
      if (decision === "cancel") announce("Preview discarded.");
      else announce("Adding it to the world.");
      if (decision === "apply") void this.follow(jobId);
      this.threadSoon();
    } catch (e) {
      this.refused(e);
      void this.refreshJob(jobId);
    }
  }

  /** Adjust: open the prompt with the plan context; the next send replaces the preview. */
  beginAdjust(jobId: string): void {
    const m = this.store.get().jobs[jobId];
    if (!m) return;
    this.set((s) => ({ ...s, adjusting: { jobId, label: m.label } }));
  }

  cancelAdjust(): void {
    this.set((s) => ({ ...s, adjusting: null }));
  }

  private async adjust(jobId: string, prompt: string): Promise<string | null> {
    const m = this.store.get().jobs[jobId];
    this.set((s) => ({ ...s, adjusting: null }));
    if (!m) return null;
    try {
      const r = await this.api.decision(jobId, "adjust", prompt);
      this.upsert(jobId, m.creatorId, (x) => applyView(x, r.job));
      if (r.followUp) {
        const f = r.followUp;
        this.upsert(f.jobId, f.creatorId, (x) => applyView(x, f));
        void this.follow(f.jobId);
      }
      this.set((s) => ({ ...s, history: [...s.history.filter((h) => h !== prompt), prompt].slice(-50) }));
      this.threadSoon();
      announce("Sent your change.");
      return r.followUp?.jobId ?? null;
    } catch (e) {
      this.refused(e);
      return null;
    }
  }

  private refused(e: unknown): void {
    const err = e instanceof AgentApiError ? e : new AgentApiError("server", String(e), null, null, null, null, null);
    const text = refusalCopy(err);
    this.set((s) => ({ ...s, notice: { kind: "refused", text, at: Date.now() } }));
    announce(text);
  }

  /** "Show me": frame the result (1.6 x its radius, 25 degrees up; instant under reduced motion). */
  focus(jobId: string): boolean {
    const m = this.store.get().jobs[jobId];
    if (!m) return false;
    const b = this.resultBox(m);
    if (!b) return false;
    const goal = frameBuild(this.view, b, { reducedMotion: effectiveReducedMotion(settingsStore.get()) });
    if (!goal) this.view.camera.frame(boxCentre(b) as [number, number, number]);
    return true;
  }

  /** Frame a just-applied job once its pieces are in the local world (the commit can trail "done"). */
  private frameWhenVisible(jobId: string, tries = 0): void {
    if (this.disposed) return;
    const m = this.store.get().jobs[jobId];
    if (!m) return;
    const ids = m.done?.roots ?? [];
    const ready = ids.length > 0 && ids.every((id) => this.entityBox(id));
    // The server's result bounds frame the build without waiting for the commit to reach us.
    if (ready || m.done?.bounds || tries >= 8) {
      if (ready || m.done?.bounds || m.focus) this.focus(jobId);
      return;
    }
    setTimeout(() => this.frameWhenVisible(jobId, tries + 1), 250);
  }

  // ------------------------------------------------------------------------------------ debug

  /** Test hook: what the UI holds for a job (labels shown, events, frozen selection). */
  debugJob(jobId: string): unknown {
    const m = this.store.get().jobs[jobId];
    return m ? { status: m.status, label: m.label, shown: m.shown, events: m.events.map((e) => ({ id: e.id, kind: e.kind, payload: e.payload })), selection: this.selectionOf(jobId), steps: m.steps } : null;
  }

  provider(): JobProvider | null {
    const ai = this.config?.provenance.ai;
    return ai ? { name: ai.provider, ...(ai.model ? { model: ai.model } : {}) } : null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.poll) clearInterval(this.poll);
    if (this.threadTimer) clearTimeout(this.threadTimer);
    for (const close of this.streams.values()) close();
    this.streams.clear();
    for (const o of this.offs.splice(0)) o();
  }
}

// One controller per live session (the HUD and the world layer share it).
const controllers = new WeakMap<NetSession, AgentController>();

export function agentFor(net: NetSession, view: WorldView, config: PublicConfig | null, me: string): AgentController {
  let c = controllers.get(net);
  if (!c) {
    c = new AgentController(net, view, config, me);
    controllers.set(net, c);
    const dbg = (window as unknown as { __bpDebug?: Record<string, unknown> }).__bpDebug;
    if (dbg) dbg["agent"] = c;
  }
  return c;
}

export type { PublicJob };
