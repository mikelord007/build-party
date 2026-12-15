/**
 * ASSET_PROVIDER=livepeer: text-to-3D (and image-to-3D) through Livepeer Agent's MCP server.
 *
 * One generation = one Livepeer run with one `create_media` step:
 *   submit_plan (free; idempotent request_key from job+step) -> priced total
 *   -> refuse when total > LIVEPEER_MAX_USD_PER_BUILD
 *   -> reserve against LIVEPEER_DAILY_CAP_USD (in-flight caps count) and the per-user daily count
 *   -> start_run with cap_usd = the per-build cap (the ONLY spending call)
 *   -> poll get_run with jittered backoff up to LIVEPEER_TIMEOUT_SEC (then cancel_run)
 *   -> get_asset -> stream the signed GLB (allow-listed https host, size cap, magic bytes)
 *   -> validate -> run finish.
 * Every transition is persisted BEFORE the call that depends on it, so a restarted server resumes
 * polling the recorded run instead of paying again; a failed / cancelled / timed-out run is terminal
 * for that job step (never resubmitted automatically).
 */
import { createHash } from "node:crypto";
import { ToolError } from "../../ai/provider.js";
import { DownloadError, GLB_MAGIC, guardedDownload } from "../download.js";
import { type GlbBudgets, validateGlb } from "../glb.js";
import type { AssetAvailability, AssetProvider, GenerateModelRequest, GeneratedModel } from "../provider.js";
import { LivepeerApi } from "./api.js";
import type { SignInState } from "./auth.js";
import { LivepeerError, type LivepeerTools } from "./mcp.js";
import type { LivepeerRunRecord, LivepeerStore } from "./store.js";

export interface LivepeerSettings {
  t3dModel: string;
  i3dModel: string;
  maxUsdPerBuild: number;
  dailyCapUsd: number;
  dailyGenerationsPerUser: number;
  timeoutMs: number;
  maxDownloadBytes: number;
  allowedAssetHosts: string[];
}

export const LIVEPEER_DEFAULTS: LivepeerSettings = {
  t3dModel: "tripo-t3d",
  i3dModel: "tripo-i3d",
  maxUsdPerBuild: 0.5,
  dailyCapUsd: 5,
  dailyGenerationsPerUser: 10,
  timeoutMs: 600_000,
  // The worker's default input cap (64 MiB); the test tractor was 44.8 MB.
  maxDownloadBytes: 64 * 1024 * 1024,
  // Observed host of the signed output URL (2026-12-14). Extend only from observed live URLs.
  allowedAssetHosts: ["storage.googleapis.com"],
};

/** Input budgets for a raw generated GLB (it is optimised before it enters a world). */
export const GENERATED_INPUT_BUDGETS: GlbBudgets = { maxBytes: 64 * 1024 * 1024, maxTriangles: 4_000_000, maxVertices: 12_000_000, maxTextureDimension: 8192, maxTextures: 16 };

export interface LivepeerProviderOptions {
  settings: LivepeerSettings;
  tools: LivepeerTools;
  store: LivepeerStore;
  /** Sign-in state without network (token file). */
  signIn: () => SignInState;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
  /** First poll delay (ms); later polls back off to pollMaxMs. */
  pollBaseMs?: number;
  pollMaxMs?: number;
  /** Time kept back from the job deadline for optimisation + commit. */
  reserveMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** Log-safe text: signed URLs (and any other URL) replaced by their host. */
const noUrls = (s: string): string => s.replace(/\bhttps?:\/\/([^/\s?#]+)\S*/gi, "<url $1>");
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

const defaultSleep =(ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new ToolError("cancelled", "the step was cancelled"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new ToolError("cancelled", "the step was cancelled"))), { once: true });
  });

/**
 * Player-facing name of the model doing the work ("Tripo", "Rodin", "Meshy"). Players never see
 * "Livepeer" (owner's wording rule): only env names, docs, the login script and logs say it.
 */
export function modelDisplayName(model: string): string {
  const m = model.trim().toLowerCase();
  if (m.startsWith("tripo")) return "Tripo";
  if (m.startsWith("rodin")) return "Rodin";
  if (m.startsWith("meshy")) return "Meshy";
  if (m.startsWith("hunyuan")) return "Hunyuan3D";
  if (m.startsWith("trellis")) return "TRELLIS";
  const head = m.split(/[-_ ]/)[0] ?? "";
  return head ? head.charAt(0).toUpperCase() + head.slice(1) : "The 3D model";
}

/** Player-facing reasons (no ids, no amounts, no provider name). Used by the planner line, Settings and fallback notes. */
export const LIVEPEER_UNAVAILABLE_COPY = {
  signin: "detailed 3D models are not set up on this server",
  dailyCap: "detailed models are paused for today",
  userCount: "you've used today's detailed 3D models",
} as const;

/** "<Model> is making a detailed model, about N minutes…" */
export function generatingLabel(name: string, secondsLeft: number): string {
  if (secondsLeft <= 75) return `${name} is finishing the detailed model…`;
  const min = Math.round(secondsLeft / 60);
  return `${name} is making a detailed model, about ${min} minute${min === 1 ? "" : "s"}…`;
}

export class LivepeerAssetProvider implements AssetProvider {
  readonly id = "livepeer" as const;
  readonly configured = true;
  readonly supportsImage = true;
  private readonly api: LivepeerApi;
  private readonly sleep: NonNullable<LivepeerProviderOptions["sleep"]>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly o: LivepeerProviderOptions) {
    this.api = new LivepeerApi(o.tools);
    this.sleep = o.sleep ?? defaultSleep;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
  }

  private get s(): LivepeerSettings {
    return this.o.settings;
  }

  /** Player-facing model name for text-to-3D (e.g. "Tripo"). */
  get displayName(): string {
    return modelDisplayName(this.s.t3dModel);
  }

  async availability(userId: string | null): Promise<AssetAvailability> {
    const st = this.o.signIn();
    if (st.state === "missing" || (st.state === "expired" && !st.refreshable)) return { textTo3D: false, imageTo3D: false, reason: "signin", message: LIVEPEER_UNAVAILABLE_COPY.signin };
    const u = await this.o.store.usage(userId, this.now());
    if (u.spentUsd + u.reservedUsd + this.s.maxUsdPerBuild > this.s.dailyCapUsd + 1e-9) return { textTo3D: false, imageTo3D: false, reason: "dailyCap", message: LIVEPEER_UNAVAILABLE_COPY.dailyCap };
    if (userId && u.userCount >= this.s.dailyGenerationsPerUser) return { textTo3D: false, imageTo3D: false, reason: "userCount", message: LIVEPEER_UNAVAILABLE_COPY.userCount };
    return { textTo3D: true, imageTo3D: true, etaSeconds: 180, modelName: this.displayName };
  }

  private async save(rec: LivepeerRunRecord, patch: Partial<LivepeerRunRecord>): Promise<LivepeerRunRecord> {
    const next = { ...rec, ...patch, updatedAt: this.now() };
    await this.o.store.put(next);
    return next;
  }

  /** Info line with the job / step ids. Never tokens, prompts' images or signed URLs (host + sizes only). */
  private info(req: GenerateModelRequest, msg: string, data: Record<string, unknown> = {}): void {
    this.o.log?.(msg, { jobId: req.jobId, stepId: req.stepId, ...data });
  }

  async generateModel(req: GenerateModelRequest): Promise<GeneratedModel> {
    const key = `livepeer-${req.jobId}-${req.stepId}`;
    const requestKey = `bp-${createHash("sha256").update(key).digest("hex").slice(0, 48)}`;
    const kind = req.image ? "image" : "text";
    const model = req.image ? this.s.i3dModel : this.s.t3dModel;
    const t0 = this.now();
    let rec = await this.o.store.get(key);
    if (rec) this.info(req, "livepeer resuming recorded run", { state: rec.state, model: rec.model });
    if (rec && (rec.state === "failed" || rec.state === "cancelled")) {
      // Terminal for this job step: never pay twice for the same request.
      this.info(req, "livepeer run not retried (terminal for this step)", { state: rec.state, error: rec.error ?? null });
      throw new ToolError(rec.state === "cancelled" ? "providerTimeout" : "providerTaskFailed", `the detailed model was not generated (${rec.error ?? rec.state})`, { retryable: false });
    }
    try {
      if (!rec || rec.state === "refused" || rec.state === "planning") {
        const av = await this.availability(req.userId ?? null);
        if (!av.textTo3D) this.info(req, "livepeer refused before planning", { reason: av.reason ?? null });
        if (!av.textTo3D) throw new ToolError(av.reason === "signin" ? "providerNotSignedIn" : "providerBudget", av.message ?? "detailed models are unavailable", { retryable: false, details: { reason: av.reason } });
        const t = this.now();
        rec = await this.save(rec && rec.state !== "refused" ? rec : { key, jobId: req.jobId, userId: req.userId ?? null, requestKey, kind, model, state: "planning", createdAt: t, updatedAt: t }, { state: "planning", model, kind });
        req.onProgress?.(0.02, `${modelDisplayName(model)} is getting ready to make a detailed model…`);
        const imageUrl = req.image ? `data:${req.image.mime};base64,${Buffer.from(req.image.bytes.buffer, req.image.bytes.byteOffset, req.image.bytes.byteLength).toString("base64")}` : undefined;
        const prompt = req.prompt.slice(0, 600);
        const plan = await this.api.submitPlan({ requestKey, request: prompt.slice(0, 200), label: prompt.slice(0, 60) || "3D model", model, prompt, ...(imageUrl ? { imageUrl } : {}) }, req.signal);
        rec = await this.save(rec, { state: "planned", runId: plan.runId, planHash: plan.planHash, totalUsd: plan.totalUsd, ...(plan.etaSeconds ? { etaSeconds: plan.etaSeconds } : {}) });
        this.info(req, "livepeer plan priced", { kind, model, priceUsd: plan.totalUsd ?? null, capUsd: this.s.maxUsdPerBuild, etaSeconds: plan.etaSeconds ?? null, ms: this.now() - t0 });
      }
      if (rec.state === "planned") {
        if ((rec.totalUsd ?? Infinity) > this.s.maxUsdPerBuild + 1e-9) {
          this.info(req, "livepeer refused: price above per-build cap", { priceUsd: rec.totalUsd ?? null, capUsd: this.s.maxUsdPerBuild });
          await this.save(rec, { state: "refused", error: `priced ${rec.totalUsd} > per-build cap ${this.s.maxUsdPerBuild}` });
          throw new ToolError("providerPriceTooHigh", `the detailed model was priced at $${rec.totalUsd?.toFixed(2)}, above the per-build cap of $${this.s.maxUsdPerBuild.toFixed(2)}`, { retryable: false, details: { priceUsd: rec.totalUsd, capUsd: this.s.maxUsdPerBuild } });
        }
        const starting: LivepeerRunRecord = { ...rec, state: "starting", capUsd: this.s.maxUsdPerBuild, startedAt: this.now(), updatedAt: this.now() };
        const r = await this.o.store.reserve(starting, { dailyCapUsd: this.s.dailyCapUsd, dailyGenerationsPerUser: this.s.dailyGenerationsPerUser });
        if (!r.ok) {
          this.info(req, "livepeer refused: budget", { reason: r.reason, priceUsd: rec.totalUsd ?? null, dailyCapUsd: this.s.dailyCapUsd, dailyGenerationsPerUser: this.s.dailyGenerationsPerUser });
          await this.save(rec, { state: "refused", error: r.reason });
          throw new ToolError("providerBudget", r.reason === "dailyCap" ? LIVEPEER_UNAVAILABLE_COPY.dailyCap : LIVEPEER_UNAVAILABLE_COPY.userCount, { retryable: false, details: { reason: r.reason } });
        }
        rec = starting;
        // The only spending call.
        await this.api.startRun(rec.runId!, rec.capUsd!, rec.planHash!, req.signal);
        rec = await this.save(rec, { state: "running" });
        this.info(req, "livepeer run started", { priceUsd: rec.totalUsd ?? null, capUsd: rec.capUsd ?? null, model });
      } else if (rec.state === "starting") {
        // Restarted between reserving and seeing start_run's answer: ask the run before (re)starting.
        const st = await this.api.getRun(rec.runId!, req.signal);
        if (/^plan/i.test(st.phase)) await this.api.startRun(rec.runId!, rec.capUsd!, rec.planHash!, req.signal);
        rec = await this.save(rec, { state: "running" });
        this.info(req, "livepeer run started (resumed)", { phase: st.phase, model: rec.model });
      }
      if (rec.state === "running") rec = await this.poll(rec, req);
      // done / downloaded: fetch (again) through a fresh signed URL.
      const out = await this.fetchModel(rec, req);
      this.info(req, "livepeer run finished", { ms: this.now() - t0, bytes: out.bytes.byteLength, costUsd: out.costUsd ?? null });
      return out;
    } catch (err) {
      const e = this.toToolError(err);
      const code = e instanceof ToolError ? e.code : "internal";
      this.info(req, code === "cancelled" ? "livepeer run cancelled" : "livepeer run failed", { code, state: rec?.state ?? null, ms: this.now() - t0 });
      throw e;
    }
  }

  private async poll(rec: LivepeerRunRecord, req: GenerateModelRequest): Promise<LivepeerRunRecord> {
    const started = rec.startedAt ?? this.now();
    const deadline = Math.min(started + this.s.timeoutMs, req.deadlineAt - (this.o.reserveMs ?? 90_000));
    const etaS = Math.max(60, rec.etaSeconds ?? 120) + 60;
    const base = this.o.pollBaseMs ?? 15_000;
    const max = this.o.pollMaxMs ?? 30_000;
    let attempt = 0;
    let transient = 0;
    let lastStatus = "";
    const secs = () => Math.round((this.now() - started) / 100) / 10;
    for (;;) {
      if (req.signal?.aborted) throw new ToolError("cancelled", "the step was cancelled");
      let st: Awaited<ReturnType<LivepeerApi["getRun"]>> | null = null;
      try {
        st = await this.api.getRun(rec.runId!, req.signal);
        transient = 0;
      } catch (err) {
        if (!(err instanceof LivepeerError) || !err.retryable || ++transient > 5) throw err;
        this.info(req, "livepeer poll error; retrying", { kind: err.kind, attempt: transient });
      }
      if (st) {
        const status = `${st.phase}/${st.slotState ?? ""}`;
        if (status !== lastStatus) {
          this.info(req, "livepeer run status", { phase: st.phase, slotState: st.slotState ?? null, elapsedS: secs() });
          lastStatus = status;
        }
        if (st.failed) {
          this.info(req, "livepeer run failed", { phase: st.phase, error: noUrls(st.error ?? "").slice(0, 120) || null, elapsedS: secs(), spentUsd: st.spentUsd ?? null });
          rec = await this.save(rec, { state: "failed", error: (st.error ?? st.phase).slice(0, 200), ...(st.spentUsd !== null ? { costUsd: st.spentUsd } : {}) });
          await this.api.finishRun(rec.runId!, "failed", [], "generation failed").catch(() => undefined);
          throw new ToolError("providerTaskFailed", `${modelDisplayName(rec.model)} could not generate the model (${st.error ?? st.phase})`.slice(0, 300), { retryable: false });
        }
        if ((/^done/i.test(st.slotState ?? "") || /^(done|result|complete)/i.test(st.phase)) && st.assetId) {
          this.info(req, "livepeer run done", { elapsedS: secs(), spentUsd: st.spentUsd ?? null });
          return this.save(rec, { state: "done", assetId: st.assetId, ...(st.spentUsd !== null ? { costUsd: st.spentUsd } : {}) });
        }
        const elapsed = (this.now() - started) / 1000;
        const left = etaS - elapsed;
        req.onProgress?.(Math.min(0.9, 0.05 + 0.85 * (elapsed / etaS)), generatingLabel(modelDisplayName(rec.model), left));
      }
      const delay = Math.min(max, base * 1.25 ** attempt++) * (0.8 + 0.4 * this.random());
      if (this.now() + delay > deadline) {
        this.info(req, "livepeer run timed out; cancelling", { elapsedS: secs(), lastStatus });
        await this.api.cancelRun(rec.runId!).catch(() => undefined);
        await this.save(rec, { state: "cancelled", error: "timed out" });
        throw new ToolError("providerTimeout", `the detailed model was not ready within ${Math.round((deadline - started) / 1000)} s; the run was cancelled`, { retryable: false });
      }
      await this.sleep(delay, req.signal);
    }
  }

  private async fetchModel(rec: LivepeerRunRecord, req: GenerateModelRequest): Promise<GeneratedModel> {
    req.onProgress?.(0.92, "Downloading the detailed model");
    const asset = await this.api.getAsset(rec.assetId!, req.signal);
    let bytes: Uint8Array;
    const host = hostOf(asset.url);
    const t = this.now();
    try {
      bytes = await guardedDownload(asset.url, { allowedHosts: this.s.allowedAssetHosts, maxBytes: this.s.maxDownloadBytes, magic: GLB_MAGIC, ...(req.signal ? { signal: req.signal } : {}), ...(this.o.fetch ? { fetch: this.o.fetch } : {}) });
      this.info(req, "livepeer model downloaded", { host, bytes: bytes.byteLength, ms: this.now() - t });
    } catch (err) {
      if (err instanceof DownloadError) this.info(req, "livepeer download failed", { host, kind: err.kind, ms: this.now() - t });
      if (err instanceof DownloadError) throw new ToolError(err.kind === "aborted" ? "cancelled" : "providerDownload", `the detailed model could not be downloaded: ${err.message}`.slice(0, 300), { retryable: err.kind === "network" || err.kind === "timeout" || err.kind === "expired" });
      throw err;
    }
    const report = validateGlb(bytes, { ...GENERATED_INPUT_BUDGETS, maxBytes: this.s.maxDownloadBytes });
    if (!report.ok) {
      await this.save(rec, { state: "failed", error: `invalid GLB: ${report.errors[0] ?? ""}`.slice(0, 200) });
      await this.api.finishRun(rec.runId!, "failed", [], "output failed validation").catch(() => undefined);
      throw new ToolError("modelInvalid", `generated model failed validation: ${report.errors.slice(0, 3).join("; ")}`.slice(0, 300), { retryable: false });
    }
    const costUsd = asset.costUsd ?? rec.costUsd ?? rec.totalUsd ?? null;
    rec = await this.save(rec, { state: "downloaded", ...(costUsd !== null ? { costUsd } : {}) });
    await this.api.finishRun(rec.runId!, "succeeded", [rec.assetId!], "Build Party imported the model").catch((e: unknown) => this.o.log?.("livepeer finish failed", { err: e instanceof Error ? e.message.slice(0, 120) : "?" }));
    return { bytes, report, taskId: rec.runId!, provider: "livepeer", credits: null, costUsd };
  }

  private toToolError(err: unknown): unknown {
    if (err instanceof ToolError) return err;
    if (err instanceof LivepeerError) {
      if (err.kind === "auth") return new ToolError("providerNotSignedIn", LIVEPEER_UNAVAILABLE_COPY.signin, { retryable: false });
      if (err.kind === "aborted") return new ToolError("cancelled", "the step was cancelled");
      if (err.kind === "timeout" || err.kind === "network") return new ToolError("providerUnavailable", `the detailed-model service is not reachable: ${err.message}`.slice(0, 300), { retryable: false });
      return new ToolError("providerUnavailable", `the detailed-model service refused the request: ${err.message}`.slice(0, 300), { retryable: false });
    }
    return err;
  }

  async cancelJob(jobId: string): Promise<void> {
    for (const rec of await this.o.store.openForJob(jobId)) {
      try {
        await this.api.cancelRun(rec.runId!);
      } catch {
        /* best effort: an unknown run / already finished */
      }
      await this.o.store.put({ ...rec, state: "cancelled", error: "job cancelled", updatedAt: this.now() });
    }
  }
}
