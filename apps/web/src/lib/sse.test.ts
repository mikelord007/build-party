import { describe, expect, it } from "vitest";
import { HttpApiClient, upsertStep } from "./api";
import { type SseEvent, createSseParser, readSse } from "./sse";
import { provenanceOf } from "./provenance";
import type { PublicConfig } from "./api";

function collect(chunks: string[]): SseEvent[] {
  const out: SseEvent[] = [];
  const p = createSseParser((e) => out.push(e));
  for (const c of chunks) p.push(c);
  p.end();
  return out;
}

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(enc.encode(x));
      c.close();
    },
  });
}

describe("SSE parser", () => {
  it("parses named events, ids, comments and multi-line data", () => {
    const evs = collect([": ping\n\n", "id: 7\nevent: step\ndata: {\"a\":1}\n\n", "data: one\ndata: two\n\n"]);
    expect(evs).toEqual([
      { event: "step", data: '{"a":1}', id: "7" },
      { event: "message", data: "one\ntwo", id: "7" },
    ]);
  });
  it("handles events split across chunks and CRLF line ends (even split inside CRLF)", () => {
    const evs = collect(["event: cre", "ated\r", "\ndata: {\"x\"", ":2}\r\n\r\n"]);
    expect(evs).toEqual([{ event: "created", data: '{"x":2}', id: null }]);
  });
  it("drops a trailing event without its blank line", () => {
    expect(collect(["event: step\ndata: 1\n"])).toEqual([]);
  });
  it("reads a fetch body", async () => {
    const out: SseEvent[] = [];
    await readSse(streamOf(["event: step\nda", "ta: 1\n\nevent: created\ndata: 2\n\n"]), (e) => out.push(e));
    expect(out.map((e) => e.event)).toEqual(["step", "created"]);
  });
});

const STEP = (key: string, status = "done", ms: number | null = 12) => ({ key, label: `Step ${key}`, status, ms, detail: null });

function fakeFetch(res: Response, seen: RequestInit[] = []): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    seen.push(init ?? {});
    return res;
  }) as typeof fetch;
}

describe("createWorld progress", () => {
  const req = { title: "Castle" };
  const sse = (body: string[]) => new Response(streamOf(body), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  const created = { worldId: "world_abc123", branchId: "main", revision: 1, steps: [STEP("disk"), STEP("seed")] };

  it("streams step events, then resolves with created (asks for SSE with the usual credentials)", async () => {
    const seen: RequestInit[] = [];
    const steps: string[] = [];
    const api = new HttpApiClient("/api", fakeFetch(sse([`event: step\ndata: ${JSON.stringify(STEP("disk"))}\n\n`, `event: step\ndata: ${JSON.stringify(STEP("seed"))}\n\nevent: created\ndata: ${JSON.stringify(created)}\n\n`]), seen));
    const r = await api.createWorld(req, { onStep: (s) => steps.push(s.key) });
    expect(steps).toEqual(["disk", "seed"]);
    expect(r.worldId).toBe("world_abc123");
    expect(r.streamed).toBe(true);
    expect(seen[0]!.credentials).toBe("include");
    expect((seen[0]!.headers as Record<string, string>)["Accept"]).toContain("text/event-stream");
    expect((seen[0]!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("an error event rejects with the server's code (after the failed step)", async () => {
    const steps: string[] = [];
    const api = new HttpApiClient("/api", fakeFetch(sse([`event: step\ndata: ${JSON.stringify({ ...STEP("disk", "failed", null), detail: "World storage is unavailable" })}\n\nevent: error\ndata: {"error":{"code":"storageUnavailable","message":"World storage is unavailable right now."}}\n\n`])));
    await expect(api.createWorld(req, { onStep: (s) => steps.push(`${s.key}:${s.status}`) })).rejects.toMatchObject({ code: "storageUnavailable", kind: "server" });
    expect(steps).toEqual(["disk:failed"]);
  });

  it("a stream that ends without created is an error, not a world", async () => {
    const api = new HttpApiClient("/api", fakeFetch(sse([`event: step\ndata: ${JSON.stringify(STEP("disk"))}\n\n`])));
    await expect(api.createWorld(req)).rejects.toMatchObject({ kind: "badResponse" });
  });

  it("falls back to the JSON answer and its steps when the server doesn't stream", async () => {
    const steps: string[] = [];
    const api = new HttpApiClient("/api", fakeFetch(new Response(JSON.stringify(created), { status: 201, headers: { "Content-Type": "application/json" } })));
    const r = await api.createWorld(req, { onStep: (s) => steps.push(s.key) });
    expect(steps).toEqual([]);
    expect(r.streamed).toBe(false);
    expect(r.steps?.map((s) => s.key)).toEqual(["disk", "seed"]);
  });

  it("a refused request (before streaming) keeps the usual error mapping", async () => {
    const api = new HttpApiClient("/api", fakeFetch(new Response(JSON.stringify({ error: { code: "rateLimited", message: "slow down" } }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "12" } })));
    await expect(api.createWorld(req)).rejects.toMatchObject({ kind: "rateLimited", retryAfterSec: 12 });
  });

  it("upsertStep replaces by key and appends new keys", () => {
    const a = upsertStep([], STEP("disk", "failed", null) as never);
    const b = upsertStep(a, STEP("disk") as never);
    expect(b).toHaveLength(1);
    expect(b[0]!.status).toBe("done");
    expect(upsertStep(b, STEP("seed") as never).map((s) => s.key)).toEqual(["disk", "seed"]);
  });
});

describe("provenance from public config", () => {
  const base: PublicConfig = {
    mode: "development",
    provenance: {
      storage: { provider: "local", label: "Local disk on this server", cloud: false, mode: "local", modeLabel: "Saved on this server's disk (local dev mode)" },
      ai: { provider: "fixture", model: null, label: "Scripted fixtures (no AI model)", fixture: true, configured: true, mode: "fixture", modeLabel: "Fixture agent (scripted rules, not an AI model)" },
      assets: { provider: "procedural", label: "Procedural generators (no external service)", cloud: false, mode: "fixture" },
    },
    ai: { configured: true, provider: "fixture", mode: "fixture", label: "Fixture agent (scripted rules, not an AI model)" },
  };
  it("uses the server's modes and labels", () => {
    const p = provenanceOf(base)!;
    expect(p).toMatchObject({ localStorage: true, fixtureAi: true, aiConfigured: true, fixtureAssets: true });
    expect(p.storageLabel).toBe("Saved on this server's disk (local dev mode)");
    expect(p.aiLabel).toMatch(/^Fixture agent/);
  });
  it("reports a live provider without its key as not configured", () => {
    const p = provenanceOf({ ...base, ai: { configured: false, provider: "anthropic", mode: "live", label: "Live AI (Claude (Anthropic))" }, provenance: { ...base.provenance, ai: { ...base.provenance.ai, fixture: false, mode: "live", configured: false } } })!;
    expect(p.fixtureAi).toBe(false);
    expect(p.aiConfigured).toBe(false);
  });
  it("falls back to cloud / fixture flags on older servers", () => {
    const p = provenanceOf({ mode: "x", provenance: { storage: { provider: "archil", label: "Archil cloud disk", cloud: true }, ai: { provider: "fixture", model: null, label: "Fixture", fixture: true } } })!;
    expect(p).toMatchObject({ localStorage: false, fixtureAi: true, aiConfigured: true, assetsLabel: null });
    expect(provenanceOf(null)).toBeNull();
  });
});
