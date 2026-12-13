/**
 * Typed API client. `HttpApiClient` wraps fetch with cookie credentials, validates every response
 * with the protocol DTO schemas and maps failures to a small error vocabulary the UI words.
 * `MockApiClient` is the in-memory stand-in used by the sandbox and tests (always labelled local).
 * Route paths are this client's proposal until apps/server publishes its router.
 */
import {
  CreateWorldRequest,
  CreateWorldResponse,
  ForkResponse,
  GalleryCard,
  GuestSessionRequest,
  HistoryListResponse,
  InviteCreateResponse,
  InviteRedeemResponse,
  JobSubmitRequest,
  NamedSaveResponse,
  PublishResponse,
  SessionIdentity,
  type Invite,
  type RemixPermission,
  type Visibility,
  createId,
} from "@buildparty/protocol";

/** Structural schema type (the protocol's Zod schemas satisfy it; no direct zod dependency here). */
export interface Schema<T> {
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
}
type Out<S> = S extends Schema<infer T> ? T : never;

function schema<T>(check: (v: unknown) => v is T, what: string): Schema<T> {
  return { safeParse: (v) => (check(v) ? { success: true, data: v } : { success: false, error: { issues: [{ message: `expected ${what}` }] } }) };
}
const AnyBody = schema((_v: unknown): _v is unknown => true, "anything");
const JobAck = schema((v: unknown): v is { jobId: string; status: "queued" } => typeof v === "object" && v !== null && typeof (v as { jobId?: unknown }).jobId === "string", "job ack");
const GalleryList: Schema<GalleryCard[]> = GalleryCard.array();

export type InviteCreateResult = Out<typeof InviteCreateResponse>;
export type InviteRedeemResult = Out<typeof InviteRedeemResponse>;
export type HistoryResult = Out<typeof HistoryListResponse>;
export type NamedSaveResult = Out<typeof NamedSaveResponse>;
export type ForkResult = Out<typeof ForkResponse>;
export type PublishResult = Out<typeof PublishResponse>;
export interface PublishInput {
  worldId: string;
  branchId: string;
  title: string;
  description: string;
  visibility: Visibility;
  remix: RemixPermission;
  showBehindTheWorld: boolean;
}

export type ApiErrorKind = "offline" | "unauthorised" | "forbidden" | "notFound" | "conflict" | "rateLimited" | "invalid" | "rejected" | "server" | "badResponse";

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Plain-language line for an error (spec 0.2: what happened, then what you can do). */
export function errorCopy(e: unknown): string {
  const kind = e instanceof ApiError ? e.kind : "server";
  switch (kind) {
    case "offline":
      return "You're offline. Try again when you're back.";
    case "unauthorised":
      return "Your session ended. Join again to keep going.";
    case "forbidden":
      return "You don't have access to that.";
    case "notFound":
      return "That isn't here any more.";
    case "conflict":
      return "Someone changed this first. Have a look and try again.";
    case "rateLimited":
      return `Your agent needs a breather. Try again in ${(e as ApiError).retryAfterSec ?? 30} seconds.`;
    case "rejected":
      return "That one's outside what Build Party can make. Try describing the game differently.";
    case "invalid":
      return "Something in that request didn't fit. Try again.";
    default:
      return "That didn't work this time. Try again.";
  }
}

export function statusToKind(status: number, code?: string): ApiErrorKind {
  if (status === 401) return "unauthorised";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "notFound";
  if (status === 409) return "conflict";
  if (status === 429) return "rateLimited";
  if (status === 422 && code === "safety") return "rejected";
  if (status === 400 || status === 422) return "invalid";
  return "server";
}

export type JobSubmitAck = { jobId: string; status: "queued" };

export interface ApiClient {
  readonly kind: "http" | "mock";
  guestSession(req: GuestSessionRequest): Promise<SessionIdentity>;
  me(): Promise<SessionIdentity | null>;
  createWorld(req: CreateWorldRequest): Promise<CreateWorldResponse>;
  createInvite(worldId: string, role: "builder" | "player" | "spectator"): Promise<InviteCreateResult>;
  redeemInvite(token: string): Promise<InviteRedeemResult>;
  submitJob(req: JobSubmitRequest): Promise<JobSubmitAck>;
  cancelJob(jobId: string): Promise<void>;
  retryJob(jobId: string): Promise<void>;
  history(worldId: string, branchId: string): Promise<HistoryResult>;
  namedSave(worldId: string, branchId: string, name: string): Promise<NamedSaveResult>;
  fork(worldId: string, branchId: string, title: string): Promise<ForkResult>;
  publish(req: PublishInput): Promise<PublishResult>;
  gallery(): Promise<GalleryCard[]>;
}

type Fetch = typeof fetch;

export class HttpApiClient implements ApiClient {
  readonly kind = "http" as const;
  constructor(
    private readonly base = "/api",
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
  ) {}

  private async call<T>(method: string, path: string, schema: Schema<T>, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        credentials: "include",
        headers: body === undefined ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError("offline", "network unavailable");
    }
    if (!res.ok) {
      let code: string | undefined;
      let message = res.statusText;
      try {
        const j = (await res.json()) as { code?: string; message?: string };
        code = j.code;
        message = j.message ?? message;
      } catch {
        /* not json */
      }
      const retry = Number(res.headers.get("Retry-After"));
      throw new ApiError(statusToKind(res.status, code), message, res.status, Number.isFinite(retry) && retry > 0 ? retry : null);
    }
    if (res.status === 204) {
      const empty = schema.safeParse(undefined);
      if (empty.success) return empty.data;
      throw new ApiError("badResponse", "empty response", 204);
    }
    const json = (await res.json()) as unknown;
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError("badResponse", parsed.error.issues[0]?.message ?? "unexpected response", res.status);
    return parsed.data;
  }

  guestSession(req: GuestSessionRequest) {
    return this.call("POST", "/session/guest", SessionIdentity, GuestSessionRequest.parse(req));
  }
  me() {
    return this.call("GET", "/session", SessionIdentity.nullable());
  }
  createWorld(req: CreateWorldRequest) {
    return this.call("POST", "/worlds", CreateWorldResponse, CreateWorldRequest.parse(req));
  }
  createInvite(worldId: string, role: "builder" | "player" | "spectator") {
    return this.call("POST", `/worlds/${encodeURIComponent(worldId)}/invites`, InviteCreateResponse, { worldId, role });
  }
  redeemInvite(token: string) {
    return this.call("POST", "/invites/redeem", InviteRedeemResponse, { token });
  }
  submitJob(req: JobSubmitRequest) {
    return this.call("POST", "/jobs", JobAck, JobSubmitRequest.parse(req));
  }
  async cancelJob(jobId: string) {
    await this.call("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, AnyBody, { jobId });
  }
  async retryJob(jobId: string) {
    await this.call("POST", `/jobs/${encodeURIComponent(jobId)}/retry`, AnyBody, { jobId });
  }
  history(worldId: string, branchId: string) {
    return this.call("GET", `/worlds/${encodeURIComponent(worldId)}/branches/${encodeURIComponent(branchId)}/history`, HistoryListResponse);
  }
  namedSave(worldId: string, branchId: string, name: string) {
    return this.call("POST", `/worlds/${encodeURIComponent(worldId)}/saves`, NamedSaveResponse, { worldId, branchId, name });
  }
  fork(worldId: string, branchId: string, title: string) {
    return this.call("POST", "/forks", ForkResponse, { source: { worldId, branchId }, title, as: "world" });
  }
  publish(req: PublishInput) {
    return this.call("POST", `/worlds/${encodeURIComponent(req.worldId)}/publish`, PublishResponse, req);
  }
  gallery() {
    return this.call("GET", "/gallery", GalleryList);
  }
}

/** In-memory API used offline. Results are local fixtures, never presented as server or AI output. */
export class MockApiClient implements ApiClient {
  readonly kind = "mock" as const;
  private identity: SessionIdentity | null = null;
  readonly jobs: JobSubmitRequest[] = [];
  failNext: ApiErrorKind | null = null;

  private maybeFail(): void {
    if (this.failNext) {
      const k = this.failNext;
      this.failNext = null;
      throw new ApiError(k, `mock ${k}`);
    }
  }

  async guestSession(req: GuestSessionRequest) {
    this.maybeFail();
    this.identity = { userId: createId("user"), displayName: req.displayName, kind: "guest", avatarColour: req.avatarColour ?? "#FF6B4A", createdAt: new Date().toISOString() };
    return this.identity;
  }
  async me() {
    return this.identity;
  }
  async createWorld(_req: CreateWorldRequest) {
    this.maybeFail();
    return { worldId: createId("world"), branchId: "main", revision: 0 };
  }
  async createInvite(worldId: string, role: "builder" | "player" | "spectator") {
    this.maybeFail();
    const token = "local-invite-token-0000";
    const now = new Date();
    const invite: Invite = { inviteId: createId("invite"), worldId, role, createdBy: this.identity?.userId ?? "usr_local", createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 7 * 86400000).toISOString(), maxUses: 50, uses: 0, revoked: false };
    return { invite, token, url: `${typeof location !== "undefined" ? location.origin : "http://localhost"}/join/${token}` };
  }
  async redeemInvite(token: string) {
    this.maybeFail();
    if (!token.startsWith("local")) throw new ApiError("notFound", "invite not found", 404);
    return { worldId: "wld_sandbox", role: "builder" as const };
  }
  async submitJob(req: JobSubmitRequest) {
    this.maybeFail();
    JobSubmitRequest.parse(req);
    this.jobs.push(req);
    return { jobId: req.jobId, status: "queued" as const };
  }
  async cancelJob() {}
  async retryJob() {}
  async history() {
    return { entries: [], checkpoints: [], nextBefore: null };
  }
  async namedSave(): Promise<NamedSaveResult> {
    throw new ApiError("server", "Named saves need the server.");
  }
  async fork(): Promise<ForkResult> {
    throw new ApiError("server", "Fork World needs the server.");
  }
  async publish(): Promise<PublishResult> {
    throw new ApiError("server", "Publish needs the server.");
  }
  async gallery() {
    this.maybeFail();
    return [] as GalleryCard[];
  }
}
