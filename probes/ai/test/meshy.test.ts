/**
 * Meshy adapter against a FAKE HTTP server that mimics the documented v2 shapes
 * (202 + task object + Retry-After; GET /openapi/v2/tasks/{id}; list {data,has_more};
 * error body {type,code,message,doc_url}). Doc-derived, not live.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildGlb } from "../src/glb.ts";
import {
  MemoryTaskStore,
  MeshyClient,
  MeshyError,
  backoffDelay,
  checkAssetUrl,
  shouldApplyWebhook,
  verifyMeshyWebhook,
  type MeshyTask,
} from "../src/meshy.ts";

type Handler = (req: IncomingMessage, body: any, res: ServerResponse) => void;
let server: Server;
let baseUrl: string;
let handler: Handler;
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      handler(req, raw ? JSON.parse(raw) : null, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => (hits.length = 0));

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
const task = (id: string, status: MeshyTask["status"], extra: Partial<MeshyTask> = {}): MeshyTask => ({
  id,
  type: "text-to-3d",
  status,
  progress: status === "SUCCEEDED" ? 100 : 0,
  created_at: Date.now(),
  started_at: 0,
  finished_at: 0,
  expires_at: null,
  task_error: null,
  input: { prompt: "a castle" },
  output: null,
  ...extra,
});

function client(store = new MemoryTaskStore(), extra: Partial<ConstructorParameters<typeof MeshyClient>[0]> = {}) {
  const sleeps: number[] = [];
  const c = new MeshyClient({
    apiKey: "msy_test",
    baseUrl,
    store,
    requestTimeoutMs: 2000,
    sleep: async (ms) => void sleeps.push(ms),
    random: () => 0.5,
    ...extra,
  });
  return { c, sleeps, store };
}

describe("backoff", () => {
  it("full jitter, capped, floored by Retry-After", () => {
    const r = () => 0.5;
    expect(backoffDelay(0, { baseMs: 1000, maxMs: 30_000, random: r })).toBe(500);
    expect(backoffDelay(3, { baseMs: 1000, maxMs: 30_000, random: r })).toBe(4000);
    expect(backoffDelay(10, { baseMs: 1000, maxMs: 30_000, random: r })).toBe(15_000);
    expect(backoffDelay(0, { baseMs: 1000, maxMs: 30_000, random: r, retryAfterMs: 5000 })).toBe(5000);
  });
});

describe("create + poll", () => {
  it("creates once, polls with Retry-After floor + jittered backoff until SUCCEEDED", async () => {
    const seq: MeshyTask["status"][] = ["PENDING", "IN_PROGRESS", "SUCCEEDED"];
    handler = (req, body, res) => {
      if (req.method === "POST") {
        expect(req.headers.authorization).toBe("Bearer msy_test");
        expect(body).toMatchObject({ prompt: "a castle", should_texture: false });
        return json(res, 202, { ...task("t1", "PENDING"), result: "t1" }, { "retry-after": "3", location: "/openapi/v2/text-to-3d/t1" });
      }
      const s = seq.shift()!;
      json(res, 200, task("t1", s, s === "SUCCEEDED" ? { output: { model_urls: { glb: "https://assets.meshy.ai/x.glb" } } } : {}), s === "SUCCEEDED" ? {} : { "retry-after": "1" });
    };
    const { c, sleeps, store } = client();
    const created = await c.textTo3D({ prompt: "a castle", should_texture: false, target_formats: ["glb"] }, "key-1");
    expect(created.id).toBe("t1");
    expect((await store.get("key-1"))?.state).toBe("created");
    const progress: string[] = [];
    const done = await c.waitForTask("t1", { deadlineAt: Date.now() + 60_000, baseDelayMs: 2000, onProgress: (t) => progress.push(t.status) });
    expect(done.status).toBe("SUCCEEDED");
    expect(progress).toEqual(["PENDING", "IN_PROGRESS", "SUCCEEDED"]);
    expect(sleeps).toEqual([1000, 2000]); // max(jitter(0)=1000, RA 1000), max(jitter(1)=2000, RA 1000)

    // Same key again: no second POST
    hits.length = 0;
    seq.push("SUCCEEDED");
    await c.textTo3D({ prompt: "a castle", should_texture: false }, "key-1");
    expect(hits.filter((h) => h.startsWith("POST"))).toHaveLength(0);
  });

  it("FAILED task -> MeshyError(task_failed) carrying task_error.code", async () => {
    handler = (_req, _b, res) => json(res, 200, task("t2", "FAILED", { task_error: { type: "invalid_input", code: "model_not_riggable", message: "no character", doc_url: null } }));
    const { c } = client();
    const err = await c.waitForTask("t2", { deadlineAt: Date.now() + 10_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(MeshyError);
    expect(err).toMatchObject({ kind: "task_failed" });
    expect(err.extra.code).toBe("model_not_riggable");
  });

  it("deadline -> timeout with the task id (resume later, never recreate)", async () => {
    let now = 1_000_000;
    handler = (_req, _b, res) => json(res, 200, task("t3", "IN_PROGRESS"), { "retry-after": "5" });
    const { c } = client(new MemoryTaskStore(), { now: () => now, sleep: async (ms) => void (now += ms) });
    const err = await c.waitForTask("t3", { deadlineAt: now + 12_000 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "timeout" });
    expect(err.extra.taskId).toBe("t3");
  });

  it("retries transient 5xx while polling", async () => {
    let n = 0;
    handler = (_req, _b, res) => (n++ === 0 ? json(res, 503, { type: "server_error", code: "service_unavailable", message: "busy", doc_url: null }) : json(res, 200, task("t4", "SUCCEEDED")));
    const { c, sleeps } = client();
    expect((await c.waitForTask("t4", { deadlineAt: Date.now() + 10_000 })).status).toBe("SUCCEEDED");
    expect(sleeps).toHaveLength(1);
  });
});

describe("idempotent create + reconciliation", () => {
  it("uncertain outcome (connection dropped after the server created the task) is reconciled by listing, not re-POSTed", async () => {
    const created: MeshyTask[] = [];
    handler = (req, body, res) => {
      if (req.method === "POST") {
        created.push(task(`t-${created.length + 1}`, "PENDING", { input: body }));
        req.socket.destroy(); // client never sees the response
        return;
      }
      if (req.url?.startsWith("/openapi/v2/tasks?")) {
        expect(req.url).toContain("type=text-to-3d");
        return json(res, 200, { data: [...created].reverse(), has_more: false });
      }
      json(res, 404, { type: "not_found", code: "task_not_found", message: "nope", doc_url: null });
    };
    const { c, store } = client();
    const t = await c.textTo3D({ prompt: "a castle", should_texture: false }, "key-drop");
    expect(t.id).toBe("t-1");
    expect(created).toHaveLength(1);
    expect(await store.get("key-drop")).toMatchObject({ state: "created", taskId: "t-1" });
  });

  it("crash recovery: a persisted 'sending' record is reconciled before any POST", async () => {
    const store = new MemoryTaskStore();
    await store.put({ key: "k", path: "/openapi/v2/text-to-3d", listType: "text-to-3d", fingerprint: { prompt: "a castle" }, state: "sending", sentAt: Date.now() - 1000, updatedAt: Date.now() });
    handler = (req, _b, res) => {
      if (req.method === "POST") throw new Error("must not POST");
      json(res, 200, { data: [task("existing", "IN_PROGRESS")], has_more: false });
    };
    const { c } = client(store);
    expect((await c.textTo3D({ prompt: "a castle" }, "k")).id).toBe("existing");
    expect(hits.some((h) => h.startsWith("POST"))).toBe(false);
  });

  it("does not adopt a task already claimed by another key; creates a new one", async () => {
    const store = new MemoryTaskStore();
    await store.put({ key: "a", path: "/openapi/v2/text-to-3d", listType: "text-to-3d", fingerprint: { prompt: "a castle" }, state: "created", taskId: "claimed", sentAt: Date.now(), updatedAt: Date.now() });
    await store.put({ key: "b", path: "/openapi/v2/text-to-3d", listType: "text-to-3d", fingerprint: { prompt: "a castle" }, state: "sending", sentAt: Date.now() - 1000, updatedAt: Date.now() });
    handler = (req, _b, res) => {
      if (req.method === "POST") return json(res, 202, task("fresh", "PENDING"));
      json(res, 200, { data: [task("claimed", "SUCCEEDED")], has_more: false });
    };
    const { c } = client(store);
    expect((await c.textTo3D({ prompt: "a castle" }, "b")).id).toBe("fresh");
  });

  it("429 rate_limit_exceeded waits Retry-After and retries; 400 is final and marks the key rejected", async () => {
    let n = 0;
    handler = (req, _b, res) => {
      if (req.method === "POST" && n++ === 0) return json(res, 429, { type: "rate_limited", code: "rate_limit_exceeded", message: "slow down", doc_url: null }, { "retry-after": "2" });
      json(res, 202, task("ok", "PENDING"));
    };
    const { c, sleeps } = client();
    expect((await c.imageTo3D({ image_url: "https://example.com/a.png" }, "img")).id).toBe("ok");
    expect(sleeps[0]).toBeGreaterThanOrEqual(2000);

    handler = (_req, _b, res) => json(res, 400, { type: "invalid_request", code: "parameter_out_of_range", message: "target_polycount", doc_url: null });
    const second = client();
    const err = await second.c.textTo3D({ prompt: "x", target_polycount: 1 }, "bad").catch((e) => e);
    expect(err).toMatchObject({ kind: "invalid_request" });
    expect(err.extra.code).toBe("parameter_out_of_range");
    expect((await second.store.get("bad"))?.state).toBe("rejected");
    expect(hits.filter((h) => h.startsWith("POST"))).toHaveLength(3);
  });

  it("pending_task_limit_reached is surfaced (queue upstream), not retried blindly", async () => {
    handler = (_req, _b, res) => json(res, 429, { type: "rate_limited", code: "pending_task_limit_reached", message: "full", doc_url: null });
    const { c } = client();
    const err = await c.rig({ input_task_id: "t1" }, "rig-1").catch((e) => e);
    expect(err).toMatchObject({ kind: "rate_limit" });
    expect(err.extra.code).toBe("pending_task_limit_reached");
  });

  it("DELETE of an IN_PROGRESS task -> conflict/task_in_progress", async () => {
    handler = (_req, _b, res) => json(res, 409, { type: "conflict", code: "task_in_progress", message: "wait", doc_url: null });
    const err = await client().c.deleteTask("t1").catch((e) => e);
    expect(err).toMatchObject({ kind: "conflict" });
    expect(err.extra.code).toBe("task_in_progress");
  });

  it("refuses a non-https, non-loopback base URL", () => {
    expect(() => new MeshyClient({ apiKey: "k", store: new MemoryTaskStore(), baseUrl: "http://api.meshy.ai" })).toThrow(/https/);
  });
});

describe("download guards", () => {
  const glb = buildGlb({ asset: { version: "2.0" } });
  function assetFetch(routes: Record<string, () => Response>) {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const r = routes[url];
      if (!r) throw new Error(`unexpected ${url}`);
      return r();
    }) as typeof fetch;
    return { f, seen };
  }
  const ok = (body: Uint8Array, headers: Record<string, string> = {}) => () =>
    new Response(body as Uint8Array<ArrayBuffer>, { status: 200, headers: { "content-type": "model/gltf-binary", "content-length": String(body.length), ...headers } });

  it("checkAssetUrl: https + allowlisted host only", () => {
    expect(checkAssetUrl("https://assets.meshy.ai/a/b.glb?Expires=1", ["assets.meshy.ai"]).hostname).toBe("assets.meshy.ai");
    for (const bad of ["http://assets.meshy.ai/a.glb", "https://evil.example/a.glb", "https://user:pw@assets.meshy.ai/a.glb", "https://assets.meshy.ai:8443/a.glb", "file:///etc/passwd", "not a url"]) {
      expect(() => checkAssetUrl(bad, ["assets.meshy.ai"])).toThrow(MeshyError);
    }
  });

  it("downloads without sending the API key and validates the GLB", async () => {
    const { f, seen } = assetFetch({ "https://assets.meshy.ai/t/model.glb?Expires=9": ok(glb) });
    const { c } = client(new MemoryTaskStore(), { fetch: f, baseUrl: "https://api.meshy.ai" });
    const t = task("t", "SUCCEEDED", { output: { model_urls: { glb: "https://assets.meshy.ai/t/model.glb?Expires=9" } }, expires_at: Date.now() + 60_000 });
    const { bytes, report } = await c.fetchGlb(t, { maxBytes: 1024 });
    expect(bytes.length).toBe(glb.length);
    expect(report.stats.version).toBe(2);
    expect(seen[0]!.auth).toBeNull();
  });

  it("re-checks redirect targets against the allowlist", async () => {
    const { f } = assetFetch({
      "https://assets.meshy.ai/r.glb": () => new Response(null, { status: 302, headers: { location: "https://evil.example/r.glb" } }),
    });
    const { c } = client(new MemoryTaskStore(), { fetch: f, baseUrl: "https://api.meshy.ai" });
    await expect(c.download("https://assets.meshy.ai/r.glb", { maxBytes: 1024 })).rejects.toThrow(/not in the allowlist/);
  });

  it("rejects wrong content-type, oversize content-length, and oversize streamed bodies", async () => {
    const big = new Uint8Array(4096);
    const { f } = assetFetch({
      "https://assets.meshy.ai/html": ok(glb, { "content-type": "text/html" }),
      "https://assets.meshy.ai/big": ok(big),
      "https://assets.meshy.ai/stream": () =>
        new Response(
          new ReadableStream({
            start(ctl) {
              for (let i = 0; i < 8; i++) ctl.enqueue(new Uint8Array(512));
              ctl.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/octet-stream" } },
        ),
    });
    const { c } = client(new MemoryTaskStore(), { fetch: f, baseUrl: "https://api.meshy.ai" });
    await expect(c.download("https://assets.meshy.ai/html", { maxBytes: 1024 })).rejects.toThrow(/content-type/);
    await expect(c.download("https://assets.meshy.ai/big", { maxBytes: 1024 })).rejects.toThrow(/content-length 4096 > max 1024/);
    await expect(c.download("https://assets.meshy.ai/stream", { maxBytes: 1024 })).rejects.toThrow(/exceeded max 1024 bytes while streaming/);
  });

  it("expired: by expires_at before fetching, and by 403 from the signed URL", async () => {
    const { f } = assetFetch({ "https://assets.meshy.ai/old.glb": () => new Response("denied", { status: 403 }) });
    const { c } = client(new MemoryTaskStore(), { fetch: f, baseUrl: "https://api.meshy.ai" });
    const expired = task("t", "SUCCEEDED", { output: { model_urls: { glb: "https://assets.meshy.ai/old.glb" } }, expires_at: Date.now() - 1 });
    await expect(c.fetchGlb(expired)).rejects.toMatchObject({ kind: "expired" });
    await expect(c.download("https://assets.meshy.ai/old.glb", { maxBytes: 10 })).rejects.toMatchObject({ kind: "expired" });
  });
});

describe("webhooks", () => {
  const body = JSON.stringify(task("w1", "SUCCEEDED"));
  it("verifies the shared-secret header in constant time and parses v2 bodies", () => {
    const v = verifyMeshyWebhook({ "X-MESHY-API-WEBHOOK-SECRET-KEY": "s3cret", "Meshy-Webhook-Version": "v2", "Meshy-Webhook-Test": "true", "X-MESHY-API-WEBHOOK-USER-ID": "u1" }, body, "s3cret");
    expect(v).toMatchObject({ version: "v2", isTest: true, userId: "u1" });
    expect((v.task as MeshyTask).id).toBe("w1");
    expect(() => verifyMeshyWebhook(new Headers({ "x-meshy-api-webhook-secret-key": "wrong" }), body, "s3cret")).toThrow(/secret mismatch/);
    expect(() => verifyMeshyWebhook({}, body, "")).toThrow(/secret mismatch/);
  });
  it("ignores duplicates and never lets IN_PROGRESS overwrite a final status", () => {
    expect(shouldApplyWebhook(undefined, { status: "IN_PROGRESS" })).toBe(true);
    expect(shouldApplyWebhook({ status: "IN_PROGRESS" }, { status: "IN_PROGRESS" })).toBe(false);
    expect(shouldApplyWebhook({ status: "SUCCEEDED" }, { status: "IN_PROGRESS" })).toBe(false);
    expect(shouldApplyWebhook({ status: "IN_PROGRESS" }, { status: "SUCCEEDED" })).toBe(true);
  });
});
