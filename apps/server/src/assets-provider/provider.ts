/**
 * Asset provider for `generateModel`: ASSET_PROVIDER=procedural | meshy | livepeer.
 *
 * - livepeer: text/image-to-3D through Livepeer Agent's MCP server (OAuth sign-in with
 *   `pnpm livepeer:login`; see ./livepeer/). Per-build price cap, daily USD cap and per-user daily
 *   count; when unavailable the planner is told so and generateModel falls back to its composeShapes
 *   `fallback` parts.
 *
 * - procedural (default, or meshy without MESHY_API_KEY): no text-to-3D; `generateModel` fails with
 *   the typed `providerNotConfigured` error (the planner then uses library prefabs / recipes).
 * - meshy: one-call Text-to-3D; the create is idempotent per (job, step) through the persisted
 *   `provider_tasks` row (written BEFORE sending, reconciled by listing tasks before any retry);
 *   polling with jittered backoff; immediate download with host/size/content-type guards; strict
 *   GLB validation (external references rejected). The caller then runs the worker's
 *   `optimiseModel` and stores the result in OUR world storage. Meshy has no cancel route:
 *   cancelling a job deletes a still-PENDING task (refund) and tolerates 409 `task_in_progress`.
 *
 * A generated static mesh is never rideable: the orchestrator places a rigged library prefab for
 * rideable creatures instead and says so in the reply.
 */
import type { Db } from "../db/db.js";
import { ToolError } from "../ai/provider.js";
import { DEFAULT_GLB_BUDGETS, type GlbReport } from "./glb.js";
import { MeshyClient, MeshyError, type TaskRecord, type TaskStore } from "./meshy.js";
import { TokenFileStore } from "./livepeer/auth.js";
import { SdkLivepeerTools, type LivepeerTools } from "./livepeer/mcp.js";
import { LIVEPEER_DEFAULTS, LivepeerAssetProvider, type LivepeerSettings } from "./livepeer/provider.js";
import { PgLivepeerStore, type LivepeerStore } from "./livepeer/store.js";

export type AssetProviderId = "procedural" | "meshy" | "livepeer";

/** Whether generation can run right now (configured, signed in, budget left). Cheap: no provider calls. */
export interface AssetAvailability {
  textTo3D: boolean;
  imageTo3D: boolean;
  /** Why not (machine-readable). */
  reason?: "notConfigured" | "signin" | "dailyCap" | "userCount";
  /** Player-facing reason, lower-case start (used in replies: "<message>, so here's a simple version"). */
  message?: string;
  /** Typical wait, for "about N minutes". */
  etaSeconds?: number;
  /** Player-facing model name ("Tripo") when available. */
  modelName?: string;
}

/** Reference picture for image-to-3D (bytes already type-checked by magic bytes at upload). */
export interface GenerateModelImage {
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg" | "image/webp";
}

export interface GenerateModelRequest {
  jobId: string;
  stepId: string;
  /** Requesting player (per-user daily limits). */
  userId?: string;
  prompt: string;
  /** Image-to-3D instead of text-to-3D (Meshy / Livepeer; procedural fails with `missingDependency`). */
  image?: GenerateModelImage;
  signal?: AbortSignal;
  deadlineAt: number;
  onProgress?: (fraction: number, label: string) => void;
}

export interface GeneratedModel {
  bytes: Uint8Array;
  report: GlbReport;
  taskId: string;
  provider: "meshy" | "livepeer";
  credits: number | null;
  /** Settled USD cost when the provider reports it (Livepeer). */
  costUsd?: number | null;
}

export interface AssetProvider {
  readonly id: AssetProviderId;
  readonly configured: boolean;
  /** Can turn a reference picture into a model (image-to-3D). */
  readonly supportsImage: boolean;
  /** Player-facing name of the model doing the work ("Tripo", "Meshy"); never the gateway's name. */
  readonly displayName: string;
  /** Can a generation start now for this player (sign-in, budget)? No provider calls. */
  availability(userId: string | null): Promise<AssetAvailability>;
  generateModel(req: GenerateModelRequest): Promise<GeneratedModel>;
  /** Best-effort cleanup of a cancelled job's provider tasks. */
  cancelJob(jobId: string): Promise<void>;
}

/** `provider_tasks`-backed idempotency store (one row per create intent). */
export class PgTaskStore implements TaskStore {
  constructor(
    private readonly db: Db,
    private readonly provider: string,
    private readonly jobId: string | null = null,
  ) {}

  async get(key: string): Promise<TaskRecord | undefined> {
    const r = await this.db.query<{ request: TaskRecord }>(`SELECT request FROM provider_tasks WHERE id = $1`, [key]);
    return r.rows[0]?.request;
  }

  async put(rec: TaskRecord): Promise<void> {
    const external = rec.taskId ?? `pending:${rec.key}`;
    const status = rec.state === "created" ? "in_progress" : rec.state === "rejected" ? "failed" : rec.state === "downloaded" ? "succeeded" : "sending";
    await this.db.query(
      `INSERT INTO provider_tasks (id, provider, external_id, job_id, kind, status, request)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET external_id = EXCLUDED.external_id, status = EXCLUDED.status, request = EXCLUDED.request, updated_at = now()`,
      [rec.key, this.provider, external, this.jobId, rec.listType, status, JSON.stringify(rec)],
    );
  }

  async all(): Promise<TaskRecord[]> {
    const r = await this.db.query<{ request: TaskRecord }>(`SELECT request FROM provider_tasks WHERE provider = $1 ORDER BY created_at DESC LIMIT 500`, [this.provider]);
    return r.rows.map((x) => x.request);
  }
}

class ProceduralAssetProvider implements AssetProvider {
  readonly id = "procedural" as const;
  readonly configured = false;
  readonly supportsImage = false;
  readonly displayName = "Procedural";
  constructor(private readonly why: string) {}
  async availability(): Promise<AssetAvailability> {
    return { textTo3D: false, imageTo3D: false, reason: "notConfigured", message: "no text-to-3D provider is configured" };
  }
  async generateModel(req: GenerateModelRequest): Promise<GeneratedModel> {
    if (req.image) {
      throw new ToolError("missingDependency", `Image-to-3D needs ASSET_PROVIDER=meshy (MESHY_API_KEY) or ASSET_PROVIDER=livepeer (signed in) (${this.why}).`, {
        hint: "image-to-3D is unavailable on this server: use placePrefab or generateStructure, or tell the player it needs a 3D asset provider",
        details: { needs: "ASSET_PROVIDER=meshy|livepeer", feature: "imageTo3D" },
      });
    }
    throw new ToolError("providerNotConfigured", `text-to-3D is not available: ${this.why}`, {
      hint: "use placePrefab (library prefabs, rigged creatures) or generateStructure (procedural recipes)",
    });
  }
  async cancelJob(): Promise<void> {}
}

export interface MeshyProviderOptions {
  db: Db;
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  allowedAssetHosts?: string[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollBaseMs?: number;
  maxBytes?: number;
}

class MeshyAssetProvider implements AssetProvider {
  readonly id = "meshy" as const;
  readonly configured = true;
  readonly supportsImage = true;
  readonly displayName = "Meshy";
  constructor(private readonly o: MeshyProviderOptions) {}

  async availability(): Promise<AssetAvailability> {
    return { textTo3D: true, imageTo3D: true };
  }

  private client(jobId: string | null): MeshyClient {
    return new MeshyClient({
      apiKey: this.o.apiKey,
      store: new PgTaskStore(this.o.db, "meshy", jobId),
      ...(this.o.baseUrl ? { baseUrl: this.o.baseUrl } : {}),
      ...(this.o.fetch ? { fetch: this.o.fetch } : {}),
      ...(this.o.allowedAssetHosts ? { allowedAssetHosts: this.o.allowedAssetHosts } : {}),
      ...(this.o.sleep ? { sleep: this.o.sleep } : {}),
    });
  }

  async generateModel(req: GenerateModelRequest): Promise<GeneratedModel> {
    const client = this.client(req.jobId);
    const key = `meshy-${req.jobId}-${req.stepId}`;
    try {
      // Idempotent: a retry of this job/step resumes the recorded task instead of paying again.
      // Image-to-3D sends the picture inline as a base64 data URI in `image_url` (no public URL of
      // ours is exposed); the client keeps the data URI out of the persisted idempotency fingerprint.
      const task = req.image
        ? await client.imageTo3D({ image_url: `data:${req.image.mime};base64,${Buffer.from(req.image.bytes.buffer, req.image.bytes.byteOffset, req.image.bytes.byteLength).toString("base64")}`, should_texture: true, target_formats: ["glb"], target_polycount: 20_000 }, key, req.signal)
        : await client.textTo3D({ prompt: req.prompt.slice(0, 600), should_texture: true, target_formats: ["glb"], target_polycount: 20_000, origin_at: "bottom", moderation: true }, key, req.signal);
      req.onProgress?.(0.05, req.image ? "3D model requested from your picture" : "3D model requested");
      const done = await client.waitForTask(task.id, {
        deadlineAt: req.deadlineAt,
        ...(req.signal ? { signal: req.signal } : {}),
        baseDelayMs: this.o.pollBaseMs ?? 3000,
        onProgress: (t) => req.onProgress?.(Math.min(0.9, (t.progress ?? 0) / 100), `3D model ${t.status.toLowerCase().replace("_", " ")} (${t.progress ?? 0}%)`),
      });
      const { bytes, report } = await client.fetchGlb(done, { maxBytes: this.o.maxBytes ?? DEFAULT_GLB_BUDGETS.maxBytes, ...(req.signal ? { signal: req.signal } : {}) });
      if (!report.ok) throw new ToolError("modelInvalid", `generated model failed validation: ${report.errors.slice(0, 3).join("; ")}`);
      await this.o.db.query(`UPDATE provider_tasks SET status = 'succeeded', result = $2, updated_at = now() WHERE id = $1`, [key, JSON.stringify({ taskId: done.id, bytes: bytes.byteLength, credits: done.consumed_credits ?? null })]);
      return { bytes, report, taskId: done.id, provider: "meshy", credits: done.consumed_credits ?? null };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (err instanceof MeshyError) {
        const code = err.kind === "task_failed" ? "providerTaskFailed" : err.kind === "payment" ? "providerBudget" : err.kind === "forbidden" ? "providerRefused" : err.kind === "timeout" ? "providerTimeout" : `provider_${err.kind}`;
        throw new ToolError(code, err.message.slice(0, 300), { retryable: err.retryable });
      }
      throw err;
    }
  }

  async cancelJob(jobId: string): Promise<void> {
    const r = await this.o.db.query<{ externalId: string }>(`SELECT external_id AS "externalId" FROM provider_tasks WHERE provider = 'meshy' AND job_id = $1 AND status IN ('sending', 'in_progress')`, [jobId]);
    const client = this.client(jobId);
    for (const row of r.rows) {
      if (row.externalId.startsWith("pending:")) continue;
      try {
        await client.deleteTask(row.externalId);
        await this.o.db.query(`UPDATE provider_tasks SET status = 'cancelled', updated_at = now() WHERE provider = 'meshy' AND external_id = $1`, [row.externalId]);
      } catch (err) {
        // No cancel route: an IN_PROGRESS task answers 409 task_in_progress and finishes on its own.
        if (!(err instanceof MeshyError && (err.kind === "conflict" || err.kind === "not_found"))) throw err;
      }
    }
  }
}

export interface LivepeerConfig {
  mcpUrl: string;
  clientId: string | null;
  tokenFile: string;
  settings: LivepeerSettings;
}

export interface CreateAssetProviderOptions extends Omit<MeshyProviderOptions, "apiKey"> {
  apiKey?: string;
  /** Test seams for ASSET_PROVIDER=livepeer. */
  livepeer?: { tools?: LivepeerTools; store?: LivepeerStore; fetch?: typeof fetch; signIn?: () => import("./livepeer/auth.js").SignInState; pollBaseMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> };
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export function createAssetProvider(config: { assets: { provider: AssetProviderId; meshyApiKey: string | null; livepeer?: LivepeerConfig | null } }, o: CreateAssetProviderOptions): AssetProvider {
  if (config.assets.provider === "livepeer") {
    const lp = config.assets.livepeer;
    if (!lp?.clientId) return new ProceduralAssetProvider("ASSET_PROVIDER=livepeer but LIVEPEER_CLIENT_ID is not set (see docs/running.md)");
    const tokens = new TokenFileStore(lp.tokenFile);
    return new LivepeerAssetProvider({
      settings: lp.settings ?? LIVEPEER_DEFAULTS,
      tools: o.livepeer?.tools ?? new SdkLivepeerTools({ url: lp.mcpUrl, clientId: lp.clientId, store: tokens, ...(o.livepeer?.fetch ? { fetch: o.livepeer.fetch } : {}) }),
      store: o.livepeer?.store ?? new PgLivepeerStore(o.db),
      signIn: o.livepeer?.signIn ?? (() => tokens.state()),
      ...(o.livepeer?.fetch ? { fetch: o.livepeer.fetch } : {}),
      ...(o.livepeer?.pollBaseMs ? { pollBaseMs: o.livepeer.pollBaseMs } : {}),
      ...(o.livepeer?.sleep ? { sleep: o.livepeer.sleep } : {}),
      ...(o.log ? { log: o.log } : {}),
    });
  }
  if (config.assets.provider === "meshy") {
    const key = o.apiKey ?? config.assets.meshyApiKey;
    if (key) return new MeshyAssetProvider({ ...o, apiKey: key });
    return new ProceduralAssetProvider("ASSET_PROVIDER=meshy but MESHY_API_KEY is not set");
  }
  return new ProceduralAssetProvider("ASSET_PROVIDER=procedural (no text-to-3D provider configured)");
}
