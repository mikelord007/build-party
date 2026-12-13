import { describe, expect, it } from "vitest";
import { ApiError, HttpApiClient, MockApiClient, errorCopy, statusToKind } from "./api";

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.url = String(url);
    seen.init = init;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", "retry-after": "7" } });
  }) as typeof fetch;
}

describe("error mapping", () => {
  it("maps HTTP status to a small vocabulary", () => {
    expect(statusToKind(401)).toBe("unauthorised");
    expect(statusToKind(403)).toBe("forbidden");
    expect(statusToKind(404)).toBe("notFound");
    expect(statusToKind(409)).toBe("conflict");
    expect(statusToKind(429)).toBe("rateLimited");
    expect(statusToKind(422, "safety")).toBe("rejected");
    expect(statusToKind(400)).toBe("invalid");
    expect(statusToKind(503)).toBe("server");
  });
  it("words errors without codes (spec 0.2)", () => {
    const msg = errorCopy(new ApiError("rateLimited", "x", 429, 12));
    expect(msg).toMatch(/12 seconds/);
    expect(errorCopy(new Error("boom"))).not.toMatch(/boom|Error/);
  });
});

describe("HttpApiClient", () => {
  it("sends cookies and JSON, validates the response with protocol schemas", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new HttpApiClient("/api", fakeFetch(200, { worldId: "wld_1", branchId: "main", revision: 0 }, seen));
    const r = await c.createWorld({ title: "Castle" });
    expect(r.worldId).toBe("wld_1");
    expect(seen.url).toBe("/api/worlds");
    expect(seen.init?.credentials).toBe("include");
    expect(seen.init?.method).toBe("POST");
  });
  it("rejects malformed responses as badResponse", async () => {
    const c = new HttpApiClient("/api", fakeFetch(200, { nope: true }));
    await expect(c.createWorld({ title: "Castle" })).rejects.toMatchObject({ kind: "badResponse" });
  });
  it("maps HTTP errors and Retry-After", async () => {
    const c = new HttpApiClient("/api", fakeFetch(429, { error: { code: "rate", message: "slow down" } }));
    await expect(c.gallery()).rejects.toMatchObject({ kind: "rateLimited", status: 429, retryAfterSec: 7 });
  });
  it("maps network failures to offline", async () => {
    const c = new HttpApiClient("/api", (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch);
    await expect(c.me()).rejects.toMatchObject({ kind: "offline" });
  });
});

describe("MockApiClient", () => {
  it("is labelled mock, redeems only local tokens, and says what needs the server", async () => {
    const m = new MockApiClient();
    expect(m.kind).toBe("mock");
    await expect(m.redeemInvite("local-abc")).resolves.toMatchObject({ worldId: "wld_sandbox" });
    await expect(m.redeemInvite("real-token")).rejects.toMatchObject({ kind: "notFound" });
    await expect(m.publish()).rejects.toThrow(/server/);
    m.failNext = "offline";
    await expect(m.gallery()).rejects.toMatchObject({ kind: "offline" });
    await expect(m.gallery()).resolves.toEqual([]);
  });
});
