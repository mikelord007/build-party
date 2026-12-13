/**
 * Meshy asset-provider adapter (API v2, docs.meshy.ai, read 2026-12-13).
 *
 * - Create: POST /openapi/v2/{text-to-3d | image-to-3d | rigging | animations} -> 202 + task object
 *   (+ `Location`, `Retry-After`). Text-to-3D one-call (`should_texture`) is the current flow;
 *   `mode: "preview" | "refine"` is deprecated (2026-12-02) and retires 2027-03-15.
 * - Read:   GET /openapi/v2/tasks/{id}, GET /openapi/v2/tasks?type=…, DELETE /openapi/v2/tasks/{id}
 *   (no cancel route; DELETE refunds PENDING tasks, 409 `task_in_progress` for IN_PROGRESS).
 * - Assets: signed URLs that stop working at `expires_at` (3 days after finish; always null for
 *   Text-to-3D, which is nevertheless deleted after 3 days). Download immediately.
 * - Webhooks: shared-secret header `X-MESHY-API-WEBHOOK-SECRET-KEY` (no HMAC), version header
 *   `Meshy-Webhook-Version`, out-of-order + duplicate deliveries.
 * - No Idempotency-Key support is documented, so creates are made idempotent client-side: the
 *   intent is persisted BEFORE sending, and any uncertain outcome (timeout, network error, 5xx)
 *   is reconciled by listing recent tasks and matching their echoed `input` before a retry.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { type GlbBudgets, type GlbReport, DEFAULT_GLB_BUDGETS, validateGlb } from "./glb.ts";

export const MESHY_BASE_URL = "https://api.meshy.ai";
/** The only asset hostname the docs name (Asset Retention page). Extend only from observed live URLs. */
export const MESHY_ASSET_HOSTS = ["assets.meshy.ai"];
export const FINAL_STATUSES = new Set(["SUCCEEDED", "FAILED", "CANCELED"]);

// ---------------------------------------------------------------------------------------------
// Shapes (recorded from the docs; loose so new fields don't break us)
// ---------------------------------------------------------------------------------------------

export const MeshyErrorBody = z.looseObject({
  type: z.string().optional(),
  code: z.string().nullable().optional(),
  message: z.string(),
  doc_url: z.string().nullable().optional(),
});
export type MeshyErrorBody = z.infer<typeof MeshyErrorBody>;

export const MeshyTask = z.looseObject({
  id: z.string(),
  type: z.string().optional(),
  status: z.enum(["PENDING", "IN_PROGRESS", "SUCCEEDED", "FAILED", "CANCELED"]),
  progress: z.number().optional(),
  created_at: z.number().optional(),
  started_at: z.number().optional(),
  finished_at: z.number().optional(),
  expires_at: z.number().nullable().optional(),
  preceding_tasks: z.number().optional(),
  consumed_credits: z.number().optional(),
  task_error: MeshyErrorBody.nullable().optional(),
  input: z.record(z.string(), z.unknown()).nullable().optional(),
  output: z
    .looseObject({
      model_urls: z.record(z.string(), z.string()).optional(),
      thumbnail_url: z.string().nullable().optional(),
      texture_urls: z.array(z.record(z.string(), z.string())).optional(),
      face_count: z.number().optional(),
      rigged_character_glb_url: z.string().nullable().optional(),
      animation_glb_url: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type MeshyTask = z.infer<typeof MeshyTask>;

export const MeshyTaskList = z.looseObject({ data: z.array(MeshyTask), has_more: z.boolean().optional() });

/** One-call Text-to-3D body (subset; see docs for every field). */
export interface TextTo3DBody {
  prompt: string;
  ai_model?: string;
  should_texture?: boolean;
  texture_model?: "meshy-7" | "meshy-n1" | "meshy-6-lite";
  texture_prompt?: string;
  enable_pbr?: boolean;
  should_remesh?: boolean;
  topology?: "triangle" | "quad";
  target_polycount?: number;
  target_formats?: Array<"glb" | "obj" | "fbx" | "stl" | "usdz" | "3mf">;
  pose_mode?: "a-pose" | "t-pose";
  moderation?: boolean;
  auto_size?: boolean;
  origin_at?: "bottom" | "center";
  [k: string]: unknown;
}
export interface ImageTo3DBody {
  image_url?: string;
  input_task_id?: string;
  ai_model?: string;
  should_texture?: boolean;
  texture_model?: "meshy-7" | "meshy-n1" | "meshy-6-lite";
  target_formats?: Array<"glb" | "obj" | "fbx" | "stl" | "usdz" | "3mf">;
  target_polycount?: number;
  [k: string]: unknown;
}
export interface RigBody {
  input_task_id?: string;
  model_url?: string;
  animation_type?: "biped" | "quadruped";
  height_meters?: number;
  [k: string]: unknown;
}
export interface AnimateBody {
  rig_task_id: string;
  action_id?: number;
  action_ids?: number[];
  motion_task_id?: string;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type MeshyErrorKind =
  | "auth" // 401
  | "payment" // 402 insufficient_credits / credit_limit_reached / plan_upgrade_required
  | "forbidden" // 403 moderation_blocked_* / ip_not_authorized / access_denied
  | "not_found" // 404 task_not_found (also: task expired and deleted)
  | "conflict" // 409 task_in_progress (delete)
  | "rate_limit" // 429 rate_limit_exceeded / pending_task_limit_reached / concurrent_task_limit_reached
  | "invalid_request" // 400 / 422
  | "server" // 5xx
  | "network"
  | "timeout"
  | "aborted"
  | "task_failed" // task reached FAILED (task_error)
  | "task_canceled"
  | "expired" // signed URL past expires_at
  | "download"; // host/protocol/size/content-type guard

export class MeshyError extends Error {
  constructor(
    readonly kind: MeshyErrorKind,
    message: string,
    readonly extra: { status?: number; code?: string | null; type?: string; retryAfterMs?: number; taskId?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: extra.cause });
    this.name = "MeshyError";
  }
  get retryable(): boolean {
    return this.kind === "rate_limit" || this.kind === "server" || this.kind === "network" || this.kind === "timeout";
  }
}

function kindForStatus(status: number): MeshyErrorKind {
  if (status === 401) return "auth";
  if (status === 402) return "payment";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "invalid_request";
}

// ---------------------------------------------------------------------------------------------
// Idempotency store
// ---------------------------------------------------------------------------------------------

export interface TaskRecord {
  key: string;
  path: string;
  listType: string;
  fingerprint: Record<string, string | number | boolean>;
  state: "sending" | "created" | "rejected" | "downloaded";
  taskId?: string;
  sentAt: number;
  updatedAt: number;
  assetFile?: string;
}

export interface TaskStore {
  get(key: string): Promise<TaskRecord | undefined>;
  put(rec: TaskRecord): Promise<void>;
  all(): Promise<TaskRecord[]>;
}

export class MemoryTaskStore implements TaskStore {
  readonly records = new Map<string, TaskRecord>();
  async get(key: string) {
    return this.records.get(key);
  }
  async put(rec: TaskRecord) {
    this.records.set(rec.key, structuredClone(rec));
  }
  async all() {
    return [...this.records.values()];
  }
}

/** JSON file store with atomic replace (write temp + rename). Single-process use. */
export class FileTaskStore implements TaskStore {
  constructor(private readonly file: string) {}
  private load(): Record<string, TaskRecord> {
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as Record<string, TaskRecord>;
    } catch {
      return {};
    }
  }
  async get(key: string) {
    return this.load()[key];
  }
  async put(rec: TaskRecord) {
    const all = this.load();
    all[rec.key] = rec;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2));
    renameSync(tmp, this.file);
  }
  async all() {
    return Object.values(this.load());
  }
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

export interface MeshyClientOptions {
  apiKey: string;
  store: TaskStore;
  baseUrl?: string;
  fetch?: typeof fetch;
  allowedAssetHosts?: string[];
  requestTimeoutMs?: number;
  maxCreateAttempts?: number;
  /** Injected for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface PollOptions {
  deadlineAt: number;
  signal?: AbortSignal;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onProgress?: (task: MeshyTask) => void;
}

export interface DownloadOptions {
  maxBytes: number;
  signal?: AbortSignal;
  /** Accepted Content-Type values (lowercase, parameters ignored). Meshy's CDN content-type is not documented. */
  contentTypes?: string[];
  timeoutMs?: number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new MeshyError("aborted", "aborted"))), { once: true });
  });

/** Full-jitter exponential backoff (AWS architecture blog), floored by the server's Retry-After. */
export function backoffDelay(attempt: number, opts: { baseMs: number; maxMs: number; retryAfterMs?: number; random: () => number }): number {
  const cap = Math.min(opts.maxMs, opts.baseMs * 2 ** attempt);
  const jittered = Math.floor(opts.random() * cap);
  return Math.max(jittered, opts.retryAfterMs ?? 0);
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : undefined;
}

/** Throws unless `url` is https on an allow-listed host with no credentials/odd port. */
export function checkAssetUrl(url: string, allowedHosts: string[]): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new MeshyError("download", `not a URL: ${url.slice(0, 80)}`);
  }
  if (u.protocol !== "https:") throw new MeshyError("download", `asset URL must be https (got ${u.protocol})`);
  if (u.username || u.password) throw new MeshyError("download", "asset URL must not carry credentials");
  if (u.port && u.port !== "443") throw new MeshyError("download", `asset URL uses non-standard port ${u.port}`);
  if (!allowedHosts.includes(u.hostname.toLowerCase())) throw new MeshyError("download", `asset host ${u.hostname} is not in the allowlist`);
  return u;
}

function fingerprintOf(body: Record<string, unknown>): Record<string, string | number | boolean> {
  const fp: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") fp[k] = v;
  return fp;
}

export class MeshyClient {
  private readonly baseUrl: string;
  private readonly f: typeof fetch;
  private readonly sleep: NonNullable<MeshyClientOptions["sleep"]>;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly hosts: string[];
  private readonly timeoutMs: number;
  private readonly maxCreateAttempts: number;

  constructor(private readonly opts: MeshyClientOptions) {
    this.baseUrl = (opts.baseUrl ?? MESHY_BASE_URL).replace(/\/$/, "");
    const u = new URL(this.baseUrl);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol !== "https:" && !loopback) throw new Error("Meshy baseUrl must be https (POST is not redirected from http)");
    this.f = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
    this.hosts = (opts.allowedAssetHosts ?? MESHY_ASSET_HOSTS).map((h) => h.toLowerCase());
    this.timeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.maxCreateAttempts = opts.maxCreateAttempts ?? 4;
  }

  // ---- low-level -------------------------------------------------------------------------

  private async request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; headers: Headers; json: unknown }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: globalThis.Response;
    try {
      res = await this.f(this.baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Accept: "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) throw new MeshyError("aborted", "aborted", { cause: err });
      if (timeout.aborted) throw new MeshyError("timeout", `${method} ${path} timed out after ${this.timeoutMs}ms`, { cause: err });
      throw new MeshyError("network", `${method} ${path}: ${(err as Error).message}`, { cause: err });
    }
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { message: text.slice(0, 200) };
      }
    }
    if (res.status >= 400) {
      const e = MeshyErrorBody.safeParse(json);
      const code = e.success ? (e.data.code ?? null) : null;
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      throw new MeshyError(kindForStatus(res.status), `${method} ${path} -> ${res.status} ${code ?? ""} ${e.success ? e.data.message : ""}`.trim(), {
        status: res.status,
        code,
        ...(e.success && e.data.type ? { type: e.data.type } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    return { status: res.status, headers: res.headers, json };
  }

  // ---- reads -----------------------------------------------------------------------------

  async getTaskWithHeaders(id: string, signal?: AbortSignal): Promise<{ task: MeshyTask; retryAfterMs?: number }> {
    const { json, headers } = await this.request("GET", `/openapi/v2/tasks/${encodeURIComponent(id)}`, undefined, signal);
    const retryAfterMs = parseRetryAfter(headers.get("retry-after"));
    return { task: MeshyTask.parse(json), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }

  async getTask(id: string, signal?: AbortSignal): Promise<MeshyTask> {
    return (await this.getTaskWithHeaders(id, signal)).task;
  }

  async listTasks(q: { type?: string; page_num?: number; page_size?: number; sort_by?: "-created_at" | "+created_at" } = {}, signal?: AbortSignal) {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    const { json } = await this.request("GET", `/openapi/v2/tasks${qs.size ? `?${qs}` : ""}`, undefined, signal);
    return MeshyTaskList.parse(json);
  }

  /** No cancel route exists in v2. DELETE refunds PENDING tasks; IN_PROGRESS -> MeshyError(conflict, code task_in_progress). */
  async deleteTask(id: string, signal?: AbortSignal): Promise<void> {
    await this.request("DELETE", `/openapi/v2/tasks/${encodeURIComponent(id)}`, undefined, signal);
  }

  // ---- creates (idempotent by caller-supplied key) ------------------------------------------

  textTo3D(body: TextTo3DBody, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/text-to-3d", "text-to-3d", body, idempotencyKey, signal);
  }
  /** @deprecated Meshy deprecated preview/refine on 2026-12-02 (retires 2027-03-15). Use textTo3D with should_texture. */
  textTo3DPreview(body: TextTo3DBody, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/text-to-3d", "text-to-3d-preview", { ...body, mode: "preview" }, idempotencyKey, signal);
  }
  /** @deprecated See textTo3DPreview. `previewTaskId` must be a SUCCEEDED preview you own. */
  textTo3DRefine(previewTaskId: string, body: Omit<TextTo3DBody, "prompt"> & { prompt?: never }, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/text-to-3d", "text-to-3d-refine", { ...body, mode: "refine", preview_task_id: previewTaskId }, idempotencyKey, signal);
  }
  imageTo3D(body: ImageTo3DBody, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/image-to-3d", "image-to-3d", body, idempotencyKey, signal);
  }
  rig(body: RigBody, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/rigging", "rig", body, idempotencyKey, signal);
  }
  animate(body: AnimateBody, idempotencyKey: string, signal?: AbortSignal) {
    return this.createTask("/openapi/v2/animations", "animate", body, idempotencyKey, signal);
  }

  /**
   * Find a task created by an earlier attempt whose response we never saw: same list type,
   * created no earlier than the attempt (minus clock skew), echoed `input` equal on every
   * primitive field we sent, and not already claimed by another key.
   */
  async reconcile(rec: TaskRecord, signal?: AbortSignal): Promise<MeshyTask | undefined> {
    const claimed = new Set((await this.opts.store.all()).filter((r) => r.taskId && r.key !== rec.key).map((r) => r.taskId!));
    const page = await this.listTasks({ type: rec.listType, page_size: 50, sort_by: "-created_at" }, signal);
    const skewMs = 120_000;
    return page.data.find((t) => {
      if (claimed.has(t.id)) return false;
      if (t.created_at !== undefined && t.created_at < rec.sentAt - skewMs) return false;
      const input = t.input ?? {};
      const keys = Object.keys(rec.fingerprint).filter((k) => k in input);
      return keys.length > 0 && keys.every((k) => input[k] === rec.fingerprint[k]);
    });
  }

  private async createTask(path: string, listType: string, body: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<MeshyTask> {
    const store = this.opts.store;
    const existing = await store.get(key);
    if (existing?.taskId) return this.getTask(existing.taskId, signal);
    if (existing?.state === "rejected") throw new MeshyError("invalid_request", `idempotency key ${key} was already rejected; use a new key`);
    const fingerprint = fingerprintOf(body);
    if (existing && existing.state === "sending") {
      // Previous process died or timed out mid-create: never re-send before reconciling.
      const found = await this.reconcile(existing, signal);
      if (found) {
        await store.put({ ...existing, state: "created", taskId: found.id, updatedAt: this.now() });
        return found;
      }
    }
    const rec: TaskRecord = { key, path, listType: listType.startsWith("text-to-3d") ? "text-to-3d" : listType, fingerprint, state: "sending", sentAt: existing?.sentAt ?? this.now(), updatedAt: this.now() };
    await store.put(rec);

    let lastErr: MeshyError | undefined;
    for (let attempt = 0; attempt < this.maxCreateAttempts; attempt++) {
      if (attempt > 0) {
        await this.sleep(backoffDelay(attempt - 1, { baseMs: 1000, maxMs: 20_000, random: this.random, ...(lastErr?.extra.retryAfterMs !== undefined ? { retryAfterMs: lastErr.extra.retryAfterMs } : {}) }), signal);
      }
      try {
        const { json } = await this.request("POST", path, body, signal);
        const task = MeshyTask.parse(json);
        await store.put({ ...rec, state: "created", taskId: task.id, updatedAt: this.now() });
        return task;
      } catch (err) {
        if (!(err instanceof MeshyError)) throw err;
        lastErr = err;
        if (err.kind === "aborted") throw err;
        if (err.kind === "rate_limit" && err.extra.code === "rate_limit_exceeded") continue; // definitely not created
        if (err.kind === "server" || err.kind === "network" || err.kind === "timeout") {
          // Outcome unknown: the task may exist. Reconcile before any retry.
          const found = await this.reconcile(rec, signal).catch(() => undefined);
          if (found) {
            await store.put({ ...rec, state: "created", taskId: found.id, updatedAt: this.now() });
            return found;
          }
          continue;
        }
        if (err.kind === "rate_limit") throw err; // pending/concurrent task limit: caller should queue
        await store.put({ ...rec, state: "rejected", updatedAt: this.now() });
        throw err;
      }
    }
    throw lastErr ?? new MeshyError("server", "create failed");
  }

  // ---- polling -----------------------------------------------------------------------------

  async waitForTask(id: string, o: PollOptions): Promise<MeshyTask> {
    const base = o.baseDelayMs ?? 2_000;
    const max = o.maxDelayMs ?? 30_000;
    let attempt = 0;
    for (;;) {
      let retryAfterMs: number | undefined;
      try {
        const r = await this.getTaskWithHeaders(id, o.signal);
        retryAfterMs = r.retryAfterMs;
        o.onProgress?.(r.task);
        if (r.task.status === "SUCCEEDED") return r.task;
        if (r.task.status === "FAILED") {
          throw new MeshyError("task_failed", `task ${id} failed: ${r.task.task_error?.code ?? ""} ${r.task.task_error?.message ?? ""}`.trim(), {
            taskId: id,
            code: r.task.task_error?.code ?? null,
            ...(r.task.task_error?.type ? { type: r.task.task_error.type } : {}),
          });
        }
        if (r.task.status === "CANCELED") throw new MeshyError("task_canceled", `task ${id} was canceled`, { taskId: id });
      } catch (err) {
        if (!(err instanceof MeshyError) || !err.retryable) throw err;
        retryAfterMs = err.extra.retryAfterMs;
      }
      const delay = backoffDelay(attempt++, { baseMs: base, maxMs: max, random: this.random, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
      if (this.now() + delay > o.deadlineAt) {
        throw new MeshyError("timeout", `task ${id} not final by deadline; resume later with waitForTask(${id})`, { taskId: id });
      }
      await this.sleep(delay, o.signal);
    }
  }

  // ---- downloads -----------------------------------------------------------------------------

  async download(url: string, o: DownloadOptions): Promise<{ bytes: Uint8Array; contentType: string | null; finalUrl: string }> {
    const accept = o.contentTypes ?? ["model/gltf-binary", "application/octet-stream", "binary/octet-stream"];
    let current = checkAssetUrl(url, this.hosts);
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 120_000);
    const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
    for (let hop = 0; hop <= 3; hop++) {
      let res: globalThis.Response;
      try {
        // Never send the Meshy API key to the asset host; follow redirects manually to re-check hosts.
        res = await this.f(current.href, { redirect: "manual", signal });
      } catch (err) {
        throw new MeshyError(timeout.aborted ? "timeout" : o.signal?.aborted ? "aborted" : "network", `download failed: ${(err as Error).message}`, { cause: err });
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new MeshyError("download", `redirect ${res.status} without Location`);
        current = checkAssetUrl(new URL(loc, current).href, this.hosts);
        continue;
      }
      if (res.status === 403 || res.status === 404 || res.status === 410) {
        throw new MeshyError("expired", `asset URL returned ${res.status} (signed URL expired or task deleted)`, { status: res.status });
      }
      if (!res.ok || !res.body) throw new MeshyError("download", `asset GET -> ${res.status}`, { status: res.status });
      const ct = res.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() ?? null;
      if (!ct || !accept.includes(ct)) {
        await res.body.cancel();
        throw new MeshyError("download", `unexpected content-type ${ct}`);
      }
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > o.maxBytes) {
        await res.body.cancel();
        throw new MeshyError("download", `content-length ${declared} > max ${o.maxBytes}`);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > o.maxBytes) {
          await reader.cancel();
          throw new MeshyError("download", `body exceeded max ${o.maxBytes} bytes while streaming`);
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) bytes.set(c, off), (off += c.byteLength);
      return { bytes, contentType: ct, finalUrl: current.href };
    }
    throw new MeshyError("download", "too many redirects");
  }

  /** Download the task's GLB right away (URLs expire) and validate it. */
  async fetchGlb(task: MeshyTask, o: { maxBytes?: number; budgets?: GlbBudgets; signal?: AbortSignal } = {}): Promise<{ bytes: Uint8Array; report: GlbReport }> {
    if (task.status !== "SUCCEEDED") throw new MeshyError("invalid_request", `task ${task.id} is ${task.status}`);
    if (task.expires_at && this.now() >= task.expires_at) throw new MeshyError("expired", `task ${task.id} assets expired at ${new Date(task.expires_at).toISOString()}`, { taskId: task.id });
    const out = task.output ?? {};
    const url = out.model_urls?.["glb"] ?? out.rigged_character_glb_url ?? out.animation_glb_url;
    if (!url) throw new MeshyError("download", `task ${task.id} has no GLB url`, { taskId: task.id });
    const budgets = o.budgets ?? DEFAULT_GLB_BUDGETS;
    const { bytes } = await this.download(url, { maxBytes: o.maxBytes ?? budgets.maxBytes, ...(o.signal ? { signal: o.signal } : {}) });
    return { bytes, report: validateGlb(bytes, budgets) };
  }
}

// ---------------------------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------------------------

export interface VerifiedWebhook {
  version: "v1" | "v2" | string;
  isTest: boolean;
  userId: string | null;
  /** Parsed v2 task object; for v1 bodies the raw JSON. */
  task: MeshyTask | unknown;
}

/**
 * Meshy webhooks carry the shared secret verbatim in `X-MESHY-API-WEBHOOK-SECRET-KEY` (no HMAC
 * signature, no timestamp). Compare in constant time (hash both sides so lengths don't leak).
 * Respond < 400 within ~25 s; store first, process later; dedupe on (id, status).
 */
export function verifyMeshyWebhook(headers: Headers | Record<string, string | undefined>, rawBody: string, secret: string): VerifiedWebhook {
  const get = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name);
    const k = Object.keys(headers).find((h) => h.toLowerCase() === name.toLowerCase());
    return k ? (headers[k] ?? null) : null;
  };
  const sent = get("x-meshy-api-webhook-secret-key") ?? "";
  const a = createHash("sha256").update(sent).digest();
  const b = createHash("sha256").update(secret).digest();
  if (!secret || !timingSafeEqual(a, b)) throw new MeshyError("auth", "webhook secret mismatch");
  const version = get("meshy-webhook-version") ?? "v1";
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new MeshyError("invalid_request", "webhook body is not JSON");
  }
  return {
    version,
    isTest: get("meshy-webhook-test") === "true",
    userId: get("x-meshy-api-webhook-user-id"),
    task: version === "v2" ? MeshyTask.parse(body) : body,
  };
}

/** Out-of-order/duplicate-safe state merge: a final status is never overwritten by IN_PROGRESS. */
export function shouldApplyWebhook(prev: Pick<MeshyTask, "status"> | undefined, next: Pick<MeshyTask, "status">): boolean {
  if (!prev) return true;
  if (FINAL_STATUSES.has(prev.status)) return false;
  if (prev.status === next.status) return false;
  return true;
}
