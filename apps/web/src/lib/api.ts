/**
 * Typed client for the Build Party server API (apps/server: auth/routes, worlds/routes,
 * worlds/history-routes, system/routes). Same origin: the server serves the app in production and
 * Vite proxies `/api` in development, so the session cookie (HttpOnly, SameSite=Lax) just works.
 *
 * Every response is checked (protocol DTO schemas where they exist, small structural guards
 * otherwise) and failures map to a short error vocabulary the UI words (`errorCopy`). The in-memory
 * stand-in for unit tests lives in `api.mock.ts`; production code only ever uses `HttpApiClient`.
 */
import {
  type AvatarOptions,
  type CreateWorldRequest,
  CreateWorldResponse,
  WorldCreateStep as WorldCreateStepSchema,
  InviteCreateResponse,
  InviteRedeemResponse,
  type Role,
  RoomReconnectResponse,
  RoomTicketResponse,
  type SeatReservation,
  SessionIdentity,
  type GalleryCard,
  type WorldCreateStep,
  type WorldState,
} from "@buildparty/protocol";
import { readSse } from "./sse";

/** Structural schema type (the protocol's Zod schemas satisfy it; no direct zod dependency here). */
export interface Schema<T> {
  safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
}

function guard<T>(check: (v: unknown) => boolean, what: string): Schema<T> {
  return { safeParse: (v) => (check(v) ? { success: true, data: v as T } : { success: false, error: { issues: [{ message: `expected ${what}` }] } }) };
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (v: unknown, ...keys: string[]) => isObj(v) && keys.every((k) => k in v);
const listOf = (key: string) => (v: unknown) => isObj(v) && Array.isArray(v[key]);
const Anything = guard<unknown>(() => true, "anything");

// ------------------------------------------------------------------------------------------ DTOs

export interface SessionInfo {
  identity: SessionIdentity;
  avatar: AvatarOptions;
  session: { expiresAt: string; via?: string };
}
export interface RecentWorld {
  worldId: string;
  title: string;
  role: Role;
  visibility: string;
  ownerName: string;
  headRevision: number;
  lastOpenedAt: string | null;
  updatedAt: string;
}
export interface WorldInfo {
  world: {
    worldId: string;
    title: string;
    description: string;
    ownerId: string;
    visibility: string;
    startEmpty: boolean;
    defaultBranchId: string;
    role: Role;
    storage: { provider: string; region: string | null };
    createdAt: string;
    updatedAt: string;
  };
  branches: { branchId: string; name: string; headRevision: number; headRevisionId: string | null }[];
}
export interface Member {
  userId: string;
  displayName: string;
  avatarColour: string;
  role: Role;
  joinedAt: string;
}
export type InvitableRole = "builder" | "player" | "spectator";
export type InviteCreateResult = ReturnType<typeof InviteCreateResponse.parse>;
export type InviteInfo = InviteCreateResult["invite"];
export interface InviteInspection {
  worldId: string;
  worldTitle: string;
  ownerName: string | null;
  role: Role;
  expiresAt: string;
}
export type RoomTicket = ReturnType<typeof RoomTicketResponse.parse>;
export interface RevisionSummary {
  revision: number;
  revisionId: string;
  manifestHash: string;
  label: string;
  /** `via` (additive): `agent` when any operation in the revision came from an agent, else `human`. */
  author: { userId: string; displayName: string; colour: string; via?: "agent" | "human" } | null;
  /** Additive, also set for author-less (system) revisions. Absent from older servers. */
  via?: "agent" | "human";
  operationIds: string[];
  createdAt: string;
}
export interface RevisionList {
  head: number;
  revisions: RevisionSummary[];
  nextBefore: number | null;
}
export interface RevisionDetail extends RevisionSummary {
  state: WorldState;
  terrainHeights: string | null;
  readOnly?: boolean;
}
/** `GET /api/config/public`: honest provenance labels (never secrets). */
export interface PublicConfig {
  mode: string;
  /** Agent availability (apps/server system/routes.ts). Absent on older servers. */
  ai?: { configured: boolean; provider: string; mode: "fixture" | "live"; label: string };
  provenance: {
    /** `mode` "local" = local dev disk (never Archil); "live" = Archil cloud disks. */
    storage: { provider: string; label: string; cloud: boolean; mode?: "local" | "live"; modeLabel?: string };
    ai: { provider: string; model: string | null; label: string; fixture: boolean; configured?: boolean; mode?: "fixture" | "live"; modeLabel?: string };
    assets?: { provider: string; label: string; cloud?: boolean; mode?: "fixture" | "live"; modeLabel?: string };
    database?: { label?: string; embedded?: boolean } | string;
  };
  playerColours?: string[];
  [k: string]: unknown;
}
/** `GET /api/worlds/:id/behind` (loose: diagnostics evolve). */
export type BehindInfo = Record<string, unknown> & {
  revision?: number;
  rooms?: { players?: number; tick?: { meanMs?: number; p95Ms?: number; maxMs?: number } }[];
};

const Session = guard<SessionInfo>((v) => has(v, "identity", "avatar") && SessionIdentity.safeParse((v as { identity: unknown }).identity).success, "session");
const Profile = guard<Omit<SessionInfo, "session">>((v) => has(v, "identity", "avatar"), "profile");
const Worlds = guard<{ worlds: RecentWorld[] }>(listOf("worlds"), "world list");
const World = guard<WorldInfo>((v) => has(v, "world", "branches"), "world");
const WorldUpdated = guard<{ world: WorldInfo["world"] }>((v) => has(v, "world"), "world");
const Transferred = guard<{ worldId: string; ownerId: string }>((v) => has(v, "worldId", "ownerId"), "ownership");
const Members = guard<{ members: Member[] }>(listOf("members"), "member list");
const Invites = guard<{ invites: InviteInfo[] }>(listOf("invites"), "invite list");
const InviteOne = guard<{ invite: InviteInfo }>((v) => has(v, "invite"), "invite");
const Inspection = guard<InviteInspection>((v) => has(v, "worldId", "worldTitle", "role", "expiresAt"), "invite details");
const Revisions = guard<RevisionList>((v) => has(v, "head") && listOf("revisions")(v), "revision list");
const Revision = guard<RevisionDetail>((v) => has(v, "revision", "state"), "revision");
const Config = guard<PublicConfig>((v) => has(v, "mode", "provenance"), "public config");
const Recovery = guard<{ url: string; token: string; expiresAt: string }>((v) => has(v, "url", "token", "expiresAt"), "recovery link");
const RoleChange = guard<{ userId: string; role: Role }>((v) => has(v, "userId", "role"), "role change");
const Behind = guard<BehindInfo>(isObj, "diagnostics");

// ---------------------------------------------------------------------------------------- errors

export type ApiErrorKind = "offline" | "unauthorised" | "forbidden" | "notFound" | "gone" | "conflict" | "rateLimited" | "invalid" | "rejected" | "server" | "badResponse";

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterSec: number | null = null,
    /** Server error code (`inviteExpired`, `roomUnavailable`...), when it sent one. */
    readonly code: string | null = null,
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
      // A status means something answered for the server (a tunnel's offline page): it is down, not you.
      return (e as ApiError).status !== null || (typeof navigator !== "undefined" && navigator.onLine !== false) ? "We can't reach Build Party right now. It may be taking a nap; try again in a little while." : "You're offline. Try again when you're back.";
    case "unauthorised":
      return "Your session ended. Join again to keep going.";
    case "forbidden":
      return "You don't have access to that.";
    case "notFound":
      return "That isn't here any more.";
    case "gone":
      return (e as ApiError).message || "That link has expired. Ask for a new one.";
    case "conflict":
      return "Someone changed this first. Have a look and try again.";
    case "rateLimited":
      return `That's a lot at once. Try again in ${(e as ApiError).retryAfterSec ?? 30} seconds.`;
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
  if (status === 404) return "notFound";
  if (status === 410) return "gone";
  if (status === 409) return "conflict";
  if (status === 429) return "rateLimited";
  if (status === 422 && code === "safety") return "rejected";
  if (status === 400 || status === 422) return "invalid";
  return "server";
}

// ---------------------------------------------------------------------------------------- client

export interface GuestRequest {
  displayName: string;
  avatarColour?: string;
  avatar?: AvatarOptions;
}

export interface ApiClient {
  readonly kind: "http" | "mock";
  /** Current session, or null when signed out (401). */
  session(): Promise<SessionInfo | null>;
  /** Start a guest session (sets the cookie). Returns the existing session if already signed in. */
  guest(req: GuestRequest): Promise<SessionInfo>;
  updateProfile(p: Partial<GuestRequest>): Promise<Omit<SessionInfo, "session">>;
  logout(): Promise<void>;
  createRecoveryLink(): Promise<{ url: string; token: string; expiresAt: string }>;
  recover(token: string): Promise<SessionInfo>;
  publicConfig(): Promise<PublicConfig>;
  /**
   * Create a world. `onStep` receives the server's creation steps as they happen (SSE); when the
   * server answers with plain JSON instead, the steps arrive only in the response's `steps`.
   */
  createWorld(req: CreateWorldRequest, opts?: CreateWorldOptions): Promise<CreateWorldResult>;
  listWorlds(): Promise<RecentWorld[]>;
  world(worldId: string): Promise<WorldInfo>;
  /** PATCH /worlds/:id. Title is 1-80 characters; visibility is owner only. */
  updateWorld(worldId: string, patch: { title?: string; description?: string; visibility?: string }): Promise<WorldInfo["world"]>;
  /** DELETE /worlds/:id (owner only; the server keeps it soft-deleted). */
  deleteWorld(worldId: string): Promise<void>;
  /** Hand the world to another member. The caller stays on as a member. */
  transferOwnership(worldId: string, userId: string): Promise<{ worldId: string; ownerId: string }>;
  members(worldId: string): Promise<Member[]>;
  setMemberRole(worldId: string, userId: string, role: InvitableRole): Promise<{ userId: string; role: Role }>;
  removeMember(worldId: string, userId: string): Promise<void>;
  createInvite(worldId: string, role: InvitableRole, opts?: { expiresInSec?: number; maxUses?: number }): Promise<InviteCreateResult>;
  listInvites(worldId: string): Promise<InviteInfo[]>;
  revokeInvite(worldId: string, inviteId: string): Promise<InviteInfo>;
  inspectInvite(token: string): Promise<InviteInspection>;
  redeemInvite(token: string): Promise<{ worldId: string; role: Role }>;
  roomTicket(worldId: string, branchId?: string): Promise<RoomTicket>;
  roomReconnect(reconnectionToken: string): Promise<{ reservation: SeatReservation }>;
  revisions(worldId: string, branchId: string, opts?: { before?: number; limit?: number }): Promise<RevisionList>;
  revision(worldId: string, branchId: string, revision: number): Promise<RevisionDetail>;
  behind(worldId: string): Promise<BehindInfo>;
  /** Public gallery. The server has no gallery route yet: an empty list, never fixtures. */
  gallery(): Promise<GalleryCard[]>;
}

export interface CreateWorldOptions {
  onStep?: (step: WorldCreateStep) => void;
}
/** `streamed`: the steps were reported live; false = they came only with the final JSON answer. */
export type CreateWorldResult = CreateWorldResponse & { streamed: boolean };

/** Replace a step with the same key (a failed retry of a step, say), else append it. */
export function upsertStep(steps: readonly WorldCreateStep[], s: WorldCreateStep): WorldCreateStep[] {
  const i = steps.findIndex((x) => x.key === s.key);
  if (i < 0) return [...steps, s];
  const next = [...steps];
  next[i] = s;
  return next;
}

/** Server error code -> client error kind, for errors reported inside a 200 SSE stream. */
const CODE_STATUS: Record<string, number> = { unauthenticated: 401, sessionExpired: 401, forbidden: 403, notFound: 404, worldNotFound: 404, conflict: 409, rateLimited: 429, invalidRequest: 400, invalidJson: 400 };

type Fetch = typeof fetch;
const enc = encodeURIComponent;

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
    if (!res.ok) throw await errorOf(res);
    return this.parse(res, schema);
  }

  private async parse<T>(res: Response, schema: Schema<T>): Promise<T> {
    if (res.status === 204) {
      const empty = schema.safeParse(undefined);
      if (empty.success) return empty.data;
      throw new ApiError("badResponse", "empty response", 204);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new ApiError("badResponse", "not JSON (is the Build Party server running?)", res.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError("badResponse", parsed.error.issues[0]?.message ?? "unexpected response", res.status);
    return parsed.data;
  }

  async session() {
    try {
      return await this.call("GET", "/session", Session);
    } catch (e) {
      if (e instanceof ApiError && e.kind === "unauthorised") return null;
      throw e;
    }
  }
  guest(req: GuestRequest) {
    return this.call("POST", "/session/guest", Session, req);
  }
  updateProfile(p: Partial<GuestRequest>) {
    return this.call("PATCH", "/me/profile", Profile, p);
  }
  async logout() {
    await this.call("POST", "/session/logout", Anything, {});
  }
  createRecoveryLink() {
    return this.call("POST", "/me/recovery-links", Recovery, {});
  }
  recover(token: string) {
    return this.call("POST", "/session/recover", Session, { token });
  }
  publicConfig() {
    return this.call("GET", "/config/public", Config);
  }
  /**
   * POST /api/worlds asking for SSE (`Accept: text/event-stream`): `step` events, then `created` or
   * `error`. Same credentials and JSON body as every other call (no EventSource: it can't POST).
   */
  async createWorld(req: CreateWorldRequest, opts: CreateWorldOptions = {}): Promise<CreateWorldResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/worlds`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json;q=0.9" },
        body: JSON.stringify(req),
      });
    } catch {
      throw new ApiError("offline", "network unavailable");
    }
    if (!res.ok) throw await errorOf(res);
    if (!(res.headers.get("Content-Type") ?? "").includes("text/event-stream") || !res.body) {
      // The server answered with plain JSON: its steps come with the result, not live.
      return { ...(await this.parse(res, CreateWorldResponse)), streamed: false };
    }
    let created: CreateWorldResponse | null = null;
    let failure: ApiError | null = null;
    try {
      await readSse(res.body, (e) => {
        let data: unknown;
        try {
          data = JSON.parse(e.data);
        } catch {
          return;
        }
        if (e.event === "step") {
          const step = WorldCreateStepSchema.safeParse(data);
          if (step.success) opts.onStep?.(step.data);
        } else if (e.event === "created") {
          const out = CreateWorldResponse.safeParse(data);
          if (out.success) created = out.data;
          else failure = new ApiError("badResponse", out.error.issues[0]?.message ?? "unexpected response", res.status);
        } else if (e.event === "error") {
          const err = (data as { error?: { code?: string; message?: string } } | null)?.error ?? {};
          const code = typeof err.code === "string" ? err.code : null;
          failure = new ApiError(statusToKind(code ? (CODE_STATUS[code] ?? 500) : 500, code ?? undefined), err.message ?? "world creation failed", null, null, code);
        }
      });
    } catch {
      if (!created && !failure) throw new ApiError("offline", "the connection dropped while the world was being created");
    }
    if (failure) throw failure;
    if (!created) throw new ApiError("badResponse", "the server stopped before the world was created", res.status);
    return { ...(created as CreateWorldResponse), streamed: true };
  }
  async listWorlds() {
    return (await this.call("GET", "/worlds", Worlds)).worlds;
  }
  world(worldId: string) {
    return this.call("GET", `/worlds/${enc(worldId)}`, World);
  }
  async updateWorld(worldId: string, patch: { title?: string; description?: string; visibility?: string }) {
    return (await this.call("PATCH", `/worlds/${enc(worldId)}`, WorldUpdated, patch)).world;
  }
  async deleteWorld(worldId: string) {
    await this.call("DELETE", `/worlds/${enc(worldId)}`, Anything);
  }
  transferOwnership(worldId: string, userId: string) {
    return this.call("POST", `/worlds/${enc(worldId)}/transfer-ownership`, Transferred, { userId });
  }
  async members(worldId: string) {
    return (await this.call("GET", `/worlds/${enc(worldId)}/members`, Members)).members;
  }
  setMemberRole(worldId: string, userId: string, role: InvitableRole) {
    return this.call("PATCH", `/worlds/${enc(worldId)}/members/${enc(userId)}`, RoleChange, { role });
  }
  async removeMember(worldId: string, userId: string) {
    await this.call("DELETE", `/worlds/${enc(worldId)}/members/${enc(userId)}`, Anything);
  }
  createInvite(worldId: string, role: InvitableRole, opts: { expiresInSec?: number; maxUses?: number } = {}) {
    return this.call("POST", `/worlds/${enc(worldId)}/invites`, InviteCreateResponse, { worldId, role, expiresInSec: opts.expiresInSec ?? 7 * 86400, maxUses: opts.maxUses ?? 25 });
  }
  async listInvites(worldId: string) {
    return (await this.call("GET", `/worlds/${enc(worldId)}/invites`, Invites)).invites;
  }
  async revokeInvite(worldId: string, inviteId: string) {
    return (await this.call("POST", `/worlds/${enc(worldId)}/invites/${enc(inviteId)}/revoke`, InviteOne, { inviteId })).invite;
  }
  inspectInvite(token: string) {
    return this.call("POST", "/invites/inspect", Inspection, { token });
  }
  redeemInvite(token: string) {
    return this.call("POST", "/invites/redeem", InviteRedeemResponse, { token });
  }
  roomTicket(worldId: string, branchId?: string) {
    return this.call("POST", `/worlds/${enc(worldId)}/room-ticket`, RoomTicketResponse, branchId ? { branchId } : {});
  }
  roomReconnect(reconnectionToken: string) {
    return this.call("POST", "/rooms/reconnect", RoomReconnectResponse, { reconnectionToken });
  }
  revisions(worldId: string, branchId: string, opts: { before?: number; limit?: number } = {}) {
    const q = new URLSearchParams();
    if (opts.before !== undefined) q.set("before", String(opts.before));
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return this.call("GET", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions${qs ? `?${qs}` : ""}`, Revisions);
  }
  revision(worldId: string, branchId: string, revision: number) {
    return this.call("GET", `/worlds/${enc(worldId)}/branches/${enc(branchId)}/revisions/${revision}`, Revision);
  }
  behind(worldId: string) {
    return this.call("GET", `/worlds/${enc(worldId)}/behind`, Behind);
  }
  async gallery() {
    return [] as GalleryCard[];
  }
}

/**
 * True when an error response did not come from the Build Party API itself: a tunnel or proxy
 * answering for a server that is down (ngrok's offline page is a 404 `text/html` with an
 * `ngrok-error-code` header), a gateway error (502/504; a 503 counts unless our API sent it as JSON,
 * e.g. "AI provider not configured"), or any reply that isn't JSON. Those mean "the server can't be
 * reached" (an outage), never "you lost access".
 */
export function isUnreachableResponse(res: Response): boolean {
  if (res.headers.get("ngrok-error-code")) return true;
  if (res.status === 502 || res.status === 504) return true;
  const type = (res.headers.get("Content-Type") ?? "").toLowerCase();
  return !type.includes("json");
}

async function errorOf(res: Response): Promise<ApiError> {
  if (isUnreachableResponse(res)) return new ApiError("offline", "the Build Party server can't be reached", res.status);
  let code: string | undefined;
  let message = res.statusText;
  try {
    const j = (await res.json()) as { error?: { code?: string; message?: string }; code?: string; message?: string };
    code = j.error?.code ?? j.code;
    message = j.error?.message ?? j.message ?? message;
  } catch {
    // Claimed JSON but isn't: not our API answering.
    return new ApiError("offline", "the Build Party server can't be reached", res.status);
  }
  const retry = Number(res.headers.get("Retry-After"));
  return new ApiError(statusToKind(res.status, code), message, res.status, Number.isFinite(retry) && retry > 0 ? retry : null, code ?? null);
}

/** Ensure there is a session: the existing one, or a new guest with these defaults. */
export async function ensureSession(api: ApiClient, defaults: GuestRequest): Promise<SessionInfo> {
  return (await api.session()) ?? (await api.guest(defaults));
}
