import { describe, expect, it } from "vitest";
import { ApiError, HttpApiClient, ensureSession, errorCopy, statusToKind } from "./api";
import { MockApiClient } from "./api.mock";

type Seen = { calls: { url: string; init?: RequestInit }[] };
function fakeFetch(routes: Record<string, [number, unknown]>, seen: Seen = { calls: [] }) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.calls.push({ url: String(url), ...(init ? { init } : {}) });
    const key = `${init?.method ?? "GET"} ${String(url)}`;
    const [status, body] = routes[key] ?? [404, { error: { code: "notFound", message: "No such API route." } }];
    if (status === 204) return new Response(null, { status });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", "retry-after": "7" } });
  }) as typeof fetch;
}

const identity = { userId: "usr_abc", displayName: "Ana", kind: "guest", avatarColour: "#F04C12", createdAt: "2026-12-01T10:00:00.000Z" };
const session = { identity, avatar: { body: "bean", hat: "none", face: "dots" }, session: { expiresAt: "2027-01-01T00:00:00.000Z" } };

describe("error mapping", () => {
  it("maps HTTP status to a small vocabulary", () => {
    expect(statusToKind(401)).toBe("unauthorised");
    expect(statusToKind(403)).toBe("forbidden");
    expect(statusToKind(404)).toBe("notFound");
    expect(statusToKind(410)).toBe("gone");
    expect(statusToKind(409)).toBe("conflict");
    expect(statusToKind(429)).toBe("rateLimited");
    expect(statusToKind(422, "safety")).toBe("rejected");
    expect(statusToKind(400)).toBe("invalid");
    expect(statusToKind(503)).toBe("server");
  });
  it("words errors without codes (spec 0.2)", () => {
    expect(errorCopy(new ApiError("rateLimited", "x", 429, 12))).toMatch(/12 seconds/);
    expect(errorCopy(new Error("boom"))).not.toMatch(/boom|Error/);
  });
});

describe("HttpApiClient (server routes)", () => {
  it("creates a world with cookies + JSON and validates the response", async () => {
    const seen: Seen = { calls: [] };
    const c = new HttpApiClient("/api", fakeFetch({ "POST /api/worlds": [201, { worldId: "wld_1", branchId: "main", revision: 1 }] }, seen));
    const r = await c.createWorld({ title: "Castle", startEmpty: true });
    expect(r.worldId).toBe("wld_1");
    expect(seen.calls[0]?.init?.credentials).toBe("include");
    expect(JSON.parse(String(seen.calls[0]?.init?.body))).toEqual({ title: "Castle", startEmpty: true });
  });
  it("session() is null when signed out and ensureSession starts a guest", async () => {
    const seen: Seen = { calls: [] };
    const c = new HttpApiClient("/api", fakeFetch({ "GET /api/session": [401, { error: { code: "unauthenticated", message: "Sign in" } }], "POST /api/session/guest": [201, { ...session, token: "t" }] }, seen));
    expect(await c.session()).toBeNull();
    const s = await ensureSession(c, { displayName: "Ana" });
    expect(s.identity.userId).toBe("usr_abc");
    expect(seen.calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual(["GET /api/session", "GET /api/session", "POST /api/session/guest"]);
  });
  it("uses the real invite, member, ticket and history routes", async () => {
    const seen: Seen = { calls: [] };
    const invite = { inviteId: "inv_1", worldId: "wld_1", role: "builder", createdBy: "usr_abc", createdAt: identity.createdAt, expiresAt: identity.createdAt, maxUses: 25, uses: 0, revoked: false };
    const c = new HttpApiClient(
      "/api",
      fakeFetch(
        {
          "POST /api/worlds/wld_1/invites": [201, { invite, token: "x".repeat(32), url: "http://localhost:5173/join#xxxx" }],
          "POST /api/invites/inspect": [200, { worldId: "wld_1", worldTitle: "Isle", ownerName: "Ana", role: "builder", expiresAt: identity.createdAt }],
          "POST /api/worlds/wld_1/invites/inv_1/revoke": [200, { invite: { ...invite, revoked: true } }],
          "GET /api/worlds/wld_1/members": [200, { members: [{ userId: "usr_abc", displayName: "Ana", avatarColour: "#F04C12", role: "owner", joinedAt: identity.createdAt }] }],
          "PATCH /api/worlds/wld_1/members/usr_b": [200, { userId: "usr_b", role: "spectator" }],
          "GET /api/worlds/wld_1/branches/main/revisions?limit=5": [200, { worldId: "wld_1", branchId: "main", head: 3, revisions: [], nextBefore: null }],
        },
        seen,
      ),
    );
    expect((await c.createInvite("wld_1", "builder", { expiresInSec: 3600, maxUses: 4 })).invite.inviteId).toBe("inv_1");
    expect(JSON.parse(String(seen.calls[0]?.init?.body))).toEqual({ worldId: "wld_1", role: "builder", expiresInSec: 3600, maxUses: 4 });
    expect((await c.inspectInvite("x".repeat(32))).worldTitle).toBe("Isle");
    expect((await c.revokeInvite("wld_1", "inv_1")).revoked).toBe(true);
    expect((await c.members("wld_1"))[0]?.role).toBe("owner");
    expect((await c.setMemberRole("wld_1", "usr_b", "spectator")).role).toBe("spectator");
    expect((await c.revisions("wld_1", "main", { limit: 5 })).head).toBe(3);
  });
  it("rejects malformed responses as badResponse", async () => {
    const c = new HttpApiClient("/api", fakeFetch({ "POST /api/worlds": [201, { nope: true }] }));
    await expect(c.createWorld({ title: "Castle" })).rejects.toMatchObject({ kind: "badResponse" });
  });
  it("maps the server error envelope, codes and Retry-After", async () => {
    const c = new HttpApiClient("/api", fakeFetch({ "POST /api/invites/redeem": [410, { error: { code: "inviteExpired", message: "This invite has expired. Ask for a new one." } }], "GET /api/worlds": [429, { error: { code: "rateLimited", message: "slow" } }] }));
    await expect(c.redeemInvite("x".repeat(32))).rejects.toMatchObject({ kind: "gone", code: "inviteExpired", message: "This invite has expired. Ask for a new one." });
    await expect(c.listWorlds()).rejects.toMatchObject({ kind: "rateLimited", status: 429, retryAfterSec: 7 });
  });
  it("maps network failures to offline", async () => {
    const c = new HttpApiClient("/api", (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch);
    await expect(c.listWorlds()).rejects.toMatchObject({ kind: "offline" });
  });
});

describe("MockApiClient (tests only)", () => {
  it("is labelled mock, redeems only local tokens, and says what needs the server", async () => {
    const m = new MockApiClient();
    expect(m.kind).toBe("mock");
    await expect(m.redeemInvite("local-abc")).resolves.toMatchObject({ worldId: "wld_local" });
    await expect(m.redeemInvite("real-token")).rejects.toMatchObject({ kind: "notFound" });
    await expect(m.roomTicket()).rejects.toThrow(/server/);
    m.failNext = "offline";
    await expect(m.gallery()).rejects.toMatchObject({ kind: "offline" });
    await expect(m.gallery()).resolves.toEqual([]);
  });
});
