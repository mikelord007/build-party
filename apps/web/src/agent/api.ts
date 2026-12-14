/**
 * HTTP client for the agent job API (same origin, session cookie). Errors keep the server's code and
 * `details.reason` so the UI can say exactly why a prompt was refused (spec 0.2, 4.8).
 */
import { isUnreachableResponse } from "../lib/api";
import type { AgentEvent, AgentUsage, OwnJob, PublicJob, ReferenceImage, SubmitRequest, ThreadMessage } from "./types";

export type AgentErrorKind = "offline" | "rateLimited" | "forbidden" | "notConfigured" | "notFound" | "conflict" | "invalid" | "server";

export class AgentApiError extends Error {
  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    readonly status: number | null,
    readonly code: string | null,
    /** `details.reason` (quota reason, providerNotConfigured...). */
    readonly reason: string | null,
    readonly retryAfterSec: number | null,
    readonly details: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "AgentApiError";
  }
}

export function kindOf(status: number, reason: string | null): AgentErrorKind {
  if (status === 503 && reason === "providerNotConfigured") return "notConfigured";
  if (status === 429) return "rateLimited";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "invalid";
  return "server";
}

/** Largest reference image the server takes (bytes). */
export const REFERENCE_IMAGE_MAX = 4 * 1024 * 1024;
export const REFERENCE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** Plain sentence for a reference image that could not be attached (client check or 413 / 415 / 429). */
export function referenceImageCopy(e: AgentApiError | { status: number | null; kind?: string; retryAfterSec?: number | null }): string {
  if (e.status === 413) return "That picture is too big. Use one under 4 MB.";
  if (e.status === 415) return "That file isn't a picture we can use. Try a PNG, JPEG or WebP image.";
  if (e.status === 429) return `That's a lot of pictures at once. Try again in ${e.retryAfterSec ?? 30} seconds.`;
  if (e.kind === "offline") return "You're offline, so the picture wasn't attached.";
  return "The picture couldn't be attached this time. Try again.";
}

/**
 * One plain sentence for a refused request (what happened, then what to do). Quota reasons keep the
 * server's own message, which already names the limit.
 */
export function refusalCopy(e: AgentApiError): string {
  switch (e.kind) {
    case "offline":
      return "You're offline, so your agent didn't get that. Try again when you're back.";
    case "notConfigured":
      return "No AI provider is set up on this server, so your agent can't build right now. Nothing was sent.";
    case "forbidden":
      return "Your role here can't ask the agent to build. Ask the owner to make you a builder.";
    case "rateLimited": {
      const wait = e.retryAfterSec ? ` Try again in ${e.retryAfterSec} seconds.` : "";
      if (e.reason?.startsWith("concurrency")) return `${e.message}${wait}`;
      if (e.reason?.startsWith("daily")) return e.message;
      return `Your agent needs a breather.${wait || " Try again in a moment."}`;
    }
    case "conflict":
      return e.message || "That changed in the meantime. Have a look and try again.";
    case "invalid":
      return "Something in that request didn't fit. Try again.";
    default:
      return "That didn't work this time. Nothing in your world changed.";
  }
}

type Fetch = typeof fetch;

export class AgentApi {
  constructor(
    readonly worldId: string,
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
    private readonly base = "/api",
  ) {}

  private url(path: string): string {
    return `${this.base}/worlds/${encodeURIComponent(this.worldId)}${path}`;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), {
        method,
        credentials: "include",
        headers: body === undefined ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new AgentApiError("offline", "network unavailable", null, null, null, null, null);
    }
    if (!res.ok && isUnreachableResponse(res)) throw new AgentApiError("offline", "the Build Party server can't be reached", res.status, null, null, null, null);
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* empty or not JSON */
    }
    if (!res.ok) {
      const err = ((json as { error?: unknown } | null)?.error ?? json ?? {}) as { code?: string; message?: string; details?: Record<string, unknown> };
      const details = err.details && typeof err.details === "object" && !Array.isArray(err.details) ? err.details : null;
      const reason = typeof details?.["reason"] === "string" ? (details["reason"] as string) : null;
      const ra = Number(res.headers.get("Retry-After"));
      throw new AgentApiError(kindOf(res.status, reason), err.message ?? res.statusText, res.status, err.code ?? null, reason, Number.isFinite(ra) && ra > 0 ? ra : null, details);
    }
    return { status: res.status, data: json as T };
  }

  /** Upload a reference image (raw PNG / JPEG / WebP body, at most 4 MiB). */
  async uploadReferenceImage(branchId: string, file: Blob): Promise<ReferenceImage> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(`/branches/${encodeURIComponent(branchId)}/reference-images`), { method: "POST", credentials: "include", headers: { "Content-Type": file.type || "application/octet-stream", Accept: "application/json" }, body: file });
    } catch {
      throw new AgentApiError("offline", "network unavailable", null, null, null, null, null);
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const err = ((json as { error?: unknown } | null)?.error ?? {}) as { code?: string; message?: string };
      const ra = Number(res.headers.get("Retry-After"));
      throw new AgentApiError(kindOf(res.status, null), err.message ?? res.statusText, res.status, err.code ?? null, null, Number.isFinite(ra) && ra > 0 ? ra : null, null);
    }
    const r = json as Partial<ReferenceImage> | null;
    if (!r || typeof r.hash !== "string") throw new AgentApiError("server", "unexpected response", res.status, null, null, null, null);
    return { hash: r.hash, mime: String(r.mime ?? file.type), bytes: Number(r.bytes ?? file.size), width: Number(r.width ?? 0), height: Number(r.height ?? 0) };
  }

  async submit(req: SubmitRequest): Promise<{ job: OwnJob; duplicate: boolean; status: number }> {
    const r = await this.call<{ job: OwnJob; duplicate: boolean }>("POST", "/jobs", req);
    return { ...r.data, status: r.status };
  }
  async list(opts: { mine?: boolean; limit?: number } = {}): Promise<(PublicJob | OwnJob)[]> {
    const q = new URLSearchParams();
    if (opts.mine) q.set("mine", "1");
    if (opts.limit) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return (await this.call<{ jobs: (PublicJob | OwnJob)[] }>("GET", `/jobs${qs ? `?${qs}` : ""}`)).data.jobs;
  }
  async job(jobId: string): Promise<PublicJob | OwnJob> {
    return (await this.call<{ job: PublicJob | OwnJob }>("GET", `/jobs/${encodeURIComponent(jobId)}`)).data.job;
  }
  async events(jobId: string, after = 0): Promise<AgentEvent[]> {
    const r = await this.call<{ events: Omit<AgentEvent, "jobId">[] }>("GET", `/jobs/${encodeURIComponent(jobId)}/events?after=${after}`);
    return r.data.events.map((e) => ({ ...e, jobId }));
  }
  /** SSE url for a job's events, resuming after persisted event id `after` (0 = from the start). */
  eventsUrl(jobId: string, after: number): string {
    return this.url(`/jobs/${encodeURIComponent(jobId)}/events?after=${Math.max(0, Math.floor(after) || 0)}`);
  }

  /**
   * Live events over SSE. `after` resumes after a refresh (query param; EventSource can't set
   * headers). On a network blip the browser reconnects by itself and sends `Last-Event-ID` (the
   * server resumes after the larger of the two); `onReopen` fires when such a reconnect succeeds.
   * `onError` fires only when the stream is closed for good (refused, or the server ended it):
   * the caller reopens with the last persisted id it holds. Returns a close function.
   */
  stream(jobId: string, after: number, onEvent: (e: AgentEvent) => void, onError: () => void, onReopen?: () => void, Source: typeof EventSource | undefined = typeof EventSource === "undefined" ? undefined : EventSource): () => void {
    if (!Source) {
      onError();
      return () => undefined;
    }
    const es = new Source(this.eventsUrl(jobId, after), { withCredentials: true });
    let dropped = false;
    let closed = false;
    const handle = (m: MessageEvent) => {
      try {
        const d = JSON.parse(String(m.data)) as AgentEvent;
        onEvent({ id: Number(d.id) || Number(m.lastEventId) || 0, jobId: d.jobId ?? jobId, at: String(d.at ?? ""), kind: String(d.kind ?? (m.type || "message")), payload: (d.payload ?? {}) as Record<string, unknown> });
      } catch {
        /* ignore malformed frames */
      }
    };
    const kinds = ["status", "plan", "step", "work", "tool", "focus", "repair", "repairOutcome", "waiting", "visible", "preview", "clarification", "conflict", "highCost", "rebase", "rebuild", "done", "message"];
    for (const k of kinds) es.addEventListener(k, handle as EventListener);
    es.onopen = () => {
      if (dropped && !closed) onReopen?.();
      dropped = false;
    };
    es.onerror = () => {
      if (closed) return;
      // CONNECTING: the browser is retrying with Last-Event-ID; leave it to it.
      if (es.readyState !== Source.CLOSED) {
        dropped = true;
        return;
      }
      closed = true;
      es.close();
      onError();
    };
    return () => {
      closed = true;
      es.close();
    };
  }
  async cancel(jobId: string, reason?: string): Promise<OwnJob> {
    return (await this.call<{ job: OwnJob }>("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, reason ? { reason } : {})).data.job;
  }
  /** `confirmHighCost` confirms a plan that stopped with highCostConfirmationRequired. */
  async retry(jobId: string, opts: { confirmHighCost?: boolean } = {}): Promise<OwnJob> {
    return (await this.call<{ job: OwnJob }>("POST", `/jobs/${encodeURIComponent(jobId)}/retry`, opts.confirmHighCost ? { confirmHighCost: true } : {})).data.job;
  }
  async answer(jobId: string, answer: string): Promise<OwnJob> {
    return (await this.call<{ job: OwnJob }>("POST", `/jobs/${encodeURIComponent(jobId)}/answer`, { answer })).data.job;
  }
  async decision(jobId: string, decision: "apply" | "adjust" | "cancel", prompt?: string): Promise<{ job: OwnJob; followUp: OwnJob | null }> {
    return (await this.call<{ job: OwnJob; followUp: OwnJob | null }>("POST", `/jobs/${encodeURIComponent(jobId)}/decision`, prompt ? { decision, prompt } : { decision })).data;
  }
  async thread(limit = 100): Promise<ThreadMessage[]> {
    return (await this.call<{ messages: ThreadMessage[] }>("GET", `/agent/thread?limit=${limit}`)).data.messages;
  }
  async usage(): Promise<AgentUsage> {
    return (await this.call<AgentUsage>("GET", "/agent/usage")).data;
  }
  async behind(): Promise<Record<string, unknown>> {
    return (await this.call<Record<string, unknown>>("GET", "/behind")).data;
  }
  async info(): Promise<{ world: Record<string, unknown>; branches: { branchId: string; name: string; headRevision: number; headRevisionId: string | null; parentBranchId?: string | null; forkedFromRevision?: number | null }[] }> {
    return (await this.call<never>("GET", "")).data;
  }
  async revisions(branchId: string, limit = 8): Promise<{ revision: number; revisionId: string; label: string; author: { displayName: string } | null; operationIds: string[]; createdAt: string; thumbnail: { url: string } | null }[]> {
    return (await this.call<{ revisions: never[] }>("GET", `/branches/${encodeURIComponent(branchId)}/revisions?limit=${limit}`)).data.revisions;
  }
}
