/**
 * Meshy adapter contract tests against a FAKE Meshy HTTP server (labelled fixtures; no live Meshy
 * calls, no real key). The fake speaks the documented v2 shapes: create -> {result}, GET task,
 * list tasks, DELETE (409 task_in_progress), signed asset URLs on assets.meshy.ai.
 *
 * Asset URLs stay `https://assets.meshy.ai/...` so the real host/protocol guards run; an injected
 * fetch routes that host to the local fake server.
 */
import http from "node:http";
import { createId } from "@buildparty/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/ai/provider.js";
import { jobErrorFor } from "../src/orchestrator/failure-copy.js";
import { buildGlb, validateGlb } from "../src/assets-provider/glb.js";
import { MeshyClient, MeshyError, MemoryTaskStore } from "../src/assets-provider/meshy.js";
import { createAssetProvider } from "../src/assets-provider/provider.js";
import { as, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer, type TestDatabase } from "./agents-helpers.js";

/** A unit cube GLB (12 triangles), the fixture "generated" model. */
function cubeGlb(extra: Record<string, unknown> = {}): Uint8Array {
  const p = [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, -0.5, -0.5, 1, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0.5, -0.5, 1, 0.5];
  const idx = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3];
  const pos = new Float32Array(p);
  const ind = new Uint16Array(idx);
  const bin = new Uint8Array(pos.byteLength + ind.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(ind.buffer), pos.byteLength);
  return buildGlb(
    {
      asset: { version: "2.0", generator: "bp-fixture" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: ind.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
        { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
      ],
      ...extra,
    },
    bin,
  );
}

/** FIXTURE: a 2x2 PNG header (signature + IHDR + IEND; CRCs not checked by the upload route). */
function tinyPng(): Buffer {
  const ihdr = Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);
}

interface FakeTask {
  id: string;
  type: string;
  status: string;
  progress: number;
  input: Record<string, unknown>;
  created_at: number;
  polls: number;
}

/** FIXTURE: fake Meshy API. Behaviour is scripted per test via `fake.script`. */
class FakeMeshy {
  server!: http.Server;
  base = "";
  tasks = new Map<string, FakeTask>();
  creates = 0;
  posts: Array<{ path: string; body: any; auth: string | undefined }> = [];
  assetRequests: Array<{ path: string; auth: string | undefined }> = [];
  script: {
    createFail?: Array<{ status: number; body: unknown; headers?: Record<string, string>; createAnyway?: boolean }>;
    pollsUntilDone?: number;
    finalStatus?: "SUCCEEDED" | "FAILED";
    glb?: Uint8Array;
    assetPath?: string;
    assetHeaders?: Record<string, string>;
    deleteStatus?: number;
  } = {};
  seq = 0;

  async start() {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address() as { port: number };
    this.base = `http://127.0.0.1:${a.port}`;
  }
  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
  reset() {
    this.tasks.clear();
    this.creates = 0;
    this.posts = [];
    this.assetRequests = [];
    this.script = {};
  }
  /** Routes https://assets.meshy.ai/* to the fake server; everything else passes through. */
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "assets.meshy.ai") return fetch(`${this.base}/__assets${url.pathname}${url.search}`, init);
    return fetch(input, init);
  };

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private newTask(type: string, input: Record<string, unknown>): FakeTask {
    const t: FakeTask = { id: `fixture-task-${++this.seq}`, type, status: "PENDING", progress: 0, input, created_at: Date.now(), polls: 0 };
    this.tasks.set(t.id, t);
    return t;
  }

  private view(t: FakeTask) {
    const done = t.status === "SUCCEEDED";
    return {
      id: t.id,
      type: t.type,
      status: t.status,
      progress: t.progress,
      created_at: t.created_at,
      input: t.input,
      ...(done ? { output: { model_urls: { glb: `https://assets.meshy.ai${this.script.assetPath ?? `/${t.id}/model.glb`}?Expires=9999999999&Signature=fixture` } }, consumed_credits: 20, expires_at: Date.now() + 3 * 86400_000 } : {}),
      ...(t.status === "FAILED" ? { task_error: { code: "generation_failed", message: "fixture failure", type: "server" } } : {}),
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url!, this.base);
    let raw = "";
    for await (const c of req) raw += c;
    const auth = req.headers.authorization;
    if (url.pathname.startsWith("/__assets/")) {
      this.assetRequests.push({ path: url.pathname, auth });
      const glb = this.script.glb ?? cubeGlb();
      res.writeHead(200, { "content-type": "model/gltf-binary", "content-length": String(glb.byteLength), ...(this.script.assetHeaders ?? {}) });
      res.end(Buffer.from(glb));
      return;
    }
    if (auth !== "Bearer msy-fixture-key") return this.json(res, 401, { status: 401, code: "invalid_api_key", message: "bad key" });
    if (req.method === "POST" && (url.pathname === "/openapi/v2/text-to-3d" || url.pathname === "/openapi/v2/image-to-3d")) {
      const type = url.pathname.slice("/openapi/v2/".length);
      const body = JSON.parse(raw);
      this.posts.push({ path: url.pathname, body, auth });
      const fail = this.script.createFail?.shift();
      if (fail) {
        if (fail.createAnyway) this.newTask(type, body);
        return this.json(res, fail.status, fail.body, fail.headers ?? {});
      }
      this.creates++;
      const t = this.newTask(type, body);
      return this.json(res, 202, { result: t.id });
    }
    if (req.method === "GET" && url.pathname === "/openapi/v2/tasks") {
      const data = [...this.tasks.values()].sort((a, b) => b.created_at - a.created_at).map((t) => this.view(t));
      return this.json(res, 200, { data, has_more: false });
    }
    const m = /^\/openapi\/v2\/tasks\/([^/]+)$/.exec(url.pathname);
    if (m) {
      const t = this.tasks.get(decodeURIComponent(m[1]!));
      if (!t) return this.json(res, 404, { status: 404, code: "task_not_found", message: "no such task" });
      if (req.method === "DELETE") {
        const st = this.script.deleteStatus ?? (t.status === "PENDING" ? 200 : 409);
        if (st === 409) return this.json(res, 409, { status: 409, code: "task_in_progress", message: "task in progress" });
        this.tasks.delete(t.id);
        res.writeHead(200).end();
        return;
      }
      t.polls++;
      const need = this.script.pollsUntilDone ?? 2;
      if (t.polls >= need) {
        t.status = this.script.finalStatus ?? "SUCCEEDED";
        t.progress = 100;
      } else {
        t.status = "IN_PROGRESS";
        t.progress = Math.round((t.polls / need) * 100);
      }
      return this.json(res, 200, this.view(t));
    }
    this.json(res, 404, { message: "unknown route" });
  }
}

const fake = new FakeMeshy();
const noSleep = async () => undefined;
let database: TestDatabase;
let s: AgentServer;
let jobOwner: string;
let jobWorld: string;

beforeAll(async () => {
  await fake.start();
  s = await startAgentServer({ env: { ASSET_PROVIDER: "meshy", MESHY_API_KEY: "msy-fixture-key" }, agents: { meshy: { baseUrl: fake.base, fetch: fake.fetch, pollBaseMs: 1, sleep: noSleep } } });
  database = s.database;
  const g = await newGuest(s.baseUrl, "Meshy");
  jobOwner = g.userId;
  jobWorld = (await as(s.baseUrl, g).post("/api/worlds", { title: "Adapter" })).body.worldId;
}, 120_000);

afterAll(async () => {
  await s?.stop();
  await fake.stop();
}, 120_000);

/** provider_tasks rows reference jobs: give direct adapter calls a minimal job row. */
async function ensureJob(jobId: string) {
  await database.db.query(
    `INSERT INTO jobs (job_id, creator_id, world_id, branch_id, idempotency_key, base_revision, status, cost_category, record)
     VALUES ($1, $2, $3, 'main', $1, 0, 'failed', 'expensive', '{}'::jsonb) ON CONFLICT DO NOTHING`,
    [jobId, jobOwner, jobWorld],
  );
  return jobId;
}

beforeEach(() => fake.reset());

function provider(extra: { maxBytes?: number } = {}) {
  return createAssetProvider({ assets: { provider: "meshy", meshyApiKey: "msy-fixture-key" } }, { db: database.db, baseUrl: fake.base, fetch: fake.fetch, sleep: noSleep, pollBaseMs: 1, ...extra });
}

const req = (jobId: string, stepId = "model") => ({ jobId, stepId, prompt: "a stone fox statue", deadlineAt: Date.now() + 60_000 });
const greq = async (jobId: string) => req(await ensureJob(jobId));

describe("Meshy adapter (fake server fixture)", () => {
  it("without a key the provider is typed 'not configured' (no silent fallback)", async () => {
    const p = createAssetProvider({ assets: { provider: "meshy", meshyApiKey: null } }, { db: database.db });
    expect(p.configured).toBe(false);
    await expect(p.generateModel(await greq("job_nokey"))).rejects.toMatchObject({ code: "providerNotConfigured" });
    const q = createAssetProvider({ assets: { provider: "procedural", meshyApiKey: "x" } }, { db: database.db });
    expect(q.id).toBe("procedural");
  });

  it("creates once, polls, downloads from the allow-listed host without the API key, validates the GLB", async () => {
    const p = provider();
    const progress: number[] = [];
    const out = await p.generateModel({ ...(await greq("job_happy")), onProgress: (f) => progress.push(f) });
    expect(out.provider).toBe("meshy");
    expect(out.taskId).toMatch(/^fixture-task-/);
    expect(out.report.ok).toBe(true);
    expect(out.report.stats.triangles).toBe(12);
    expect(fake.creates).toBe(1);
    expect(fake.posts[0]!.body).toMatchObject({ should_texture: true, target_formats: ["glb"], moderation: true });
    expect(fake.assetRequests).toHaveLength(1);
    expect(fake.assetRequests[0]!.auth).toBeUndefined(); // never leak the key to the CDN
    expect(progress.length).toBeGreaterThan(1);
    const row = await database.db.query(`SELECT status, external_id FROM provider_tasks WHERE id = 'meshy-job_happy-model'`);
    expect(row.rows[0]).toMatchObject({ status: "succeeded", external_id: out.taskId });
    // A retry of the same job/step resumes the recorded task: no second paid create.
    const again = await p.generateModel(await greq("job_happy"));
    expect(again.taskId).toBe(out.taskId);
    expect(fake.creates).toBe(1);
  });

  it("a 5xx whose task was actually created is reconciled from the task list (no duplicate create)", async () => {
    fake.script.createFail = [{ status: 502, body: { message: "bad gateway" }, createAnyway: true }];
    const out = await provider().generateModel(await greq("job_5xx"));
    expect(fake.posts).toHaveLength(1);
    expect(fake.tasks.size).toBe(1);
    expect(out.taskId).toBe([...fake.tasks.keys()][0]);
  });

  it("429 rate_limit_exceeded honours Retry-After and retries; pending_task_limit is surfaced", async () => {
    const slept: number[] = [];
    const client = new MeshyClient({ apiKey: "msy-fixture-key", store: new MemoryTaskStore(), baseUrl: fake.base, fetch: fake.fetch, sleep: async (ms) => void slept.push(ms), random: () => 0 });
    fake.script.createFail = [{ status: 429, body: { status: 429, code: "rate_limit_exceeded", message: "slow down" }, headers: { "retry-after": "2" } }];
    const t = await client.textTo3D({ prompt: "a lamp" }, "k-429");
    expect(t.id).toMatch(/^fixture-task-/);
    expect(slept[0]).toBeGreaterThanOrEqual(2000);
    fake.script.createFail = [{ status: 429, body: { status: 429, code: "pending_task_limit_reached", message: "queue full" } }];
    await expect(client.textTo3D({ prompt: "a chair" }, "k-limit")).rejects.toMatchObject({ kind: "rate_limit" });
  });

  it("a failed task is a typed tool error; 402 is a budget error and the key is not reused", async () => {
    fake.script.finalStatus = "FAILED";
    await expect(provider().generateModel(await greq("job_failed"))).rejects.toMatchObject({ code: "providerTaskFailed" });
    fake.reset();
    fake.script.createFail = [{ status: 402, body: { status: 402, code: "insufficient_credits", message: "no credits" } }];
    const err = await provider().generateModel(await greq("job_402")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("providerBudget");
    await expect(provider().generateModel(await greq("job_402"))).rejects.toMatchObject({ code: "provider_invalid_request" });
  });

  it("download guards: host allow-list, https only, redirects re-checked, size and content-type limits", async () => {
    const client = new MeshyClient({ apiKey: "msy-fixture-key", store: new MemoryTaskStore(), baseUrl: fake.base, fetch: fake.fetch, sleep: noSleep });
    const dl = (u: string, max = 1_000_000) => client.download(u, { maxBytes: max });
    await expect(dl("https://evil.example.com/model.glb")).rejects.toMatchObject({ kind: "download" });
    await expect(dl("http://assets.meshy.ai/model.glb")).rejects.toMatchObject({ kind: "download" });
    await expect(dl("https://user:pw@assets.meshy.ai/model.glb")).rejects.toMatchObject({ kind: "download" });
    await expect(dl("https://assets.meshy.ai:8443/model.glb")).rejects.toMatchObject({ kind: "download" });
    await expect(dl("https://assets.meshy.ai/model.glb", 100)).rejects.toThrow(/content-length/);
    fake.script.assetHeaders = { "content-type": "text/html" };
    await expect(dl("https://assets.meshy.ai/model.glb")).rejects.toThrow(/content-type/);
    fake.script.assetHeaders = {};
    expect((await dl("https://assets.meshy.ai/model.glb")).bytes.byteLength).toBeGreaterThan(100);
  });

  it("strict GLB validation rejects external references before anything is stored", async () => {
    fake.script.glb = cubeGlb({ images: [{ uri: "https://tracker.example.com/x.png" }] });
    expect(validateGlb(fake.script.glb).ok).toBe(false);
    await expect(provider().generateModel(await greq("job_extref"))).rejects.toMatchObject({ code: "modelInvalid" });
    expect(validateGlb(new Uint8Array([1, 2, 3])).ok).toBe(false);
  });

  it("image-to-3D: POST /openapi/v2/image-to-3d with the picture as a data URI; key only in the API Authorization header", async () => {
    const img = tinyPng();
    const out = await provider().generateModel({ ...(await greq("job_img")), image: { bytes: new Uint8Array(img), mime: "image/png" } });
    expect(out.report.ok).toBe(true);
    expect(fake.creates).toBe(1);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0]!.path).toBe("/openapi/v2/image-to-3d");
    expect(fake.posts[0]!.auth).toBe("Bearer msy-fixture-key");
    expect(fake.posts[0]!.body).toEqual({ image_url: `data:image/png;base64,${img.toString("base64")}`, should_texture: true, target_formats: ["glb"], target_polycount: 20_000 });
    expect(fake.assetRequests).toHaveLength(1);
    expect(fake.assetRequests[0]!.auth).toBeUndefined();
    const row = await database.db.query<{ r: string; status: string }>(`SELECT request::text AS r, status FROM provider_tasks WHERE id = 'meshy-job_img-model'`);
    expect(row.rows[0]!.status).toBe("succeeded");
    expect(row.rows[0]!.r).not.toContain("data:");
    expect(row.rows[0]!.r).not.toContain(img.toString("base64"));
    expect(row.rows[0]!.r).not.toContain("msy-fixture-key");
    // A retry of the same job/step resumes the recorded task: no second paid create.
    expect((await provider().generateModel({ ...(await greq("job_img")), image: { bytes: new Uint8Array(img), mime: "image/png" } })).taskId).toBe(out.taskId);
    expect(fake.creates).toBe(1);
  });

  it("image-to-3D without the Meshy provider is a typed missingDependency with player-facing copy", async () => {
    const img = { bytes: new Uint8Array(tinyPng()), mime: "image/png" as const };
    for (const cfg of [{ provider: "procedural" as const, meshyApiKey: null }, { provider: "meshy" as const, meshyApiKey: null }]) {
      const err = (await createAssetProvider({ assets: cfg }, { db: database.db }).generateModel({ ...(await greq("job_img_none")), image: img }).catch((e: unknown) => e)) as ToolError;
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe("missingDependency");
      expect(err.message).toMatch(/Image-to-3D needs ASSET_PROVIDER=meshy/);
      const je = jobErrorFor({ code: err.code, message: err.message, retryable: err.retryable });
      expect(je).toMatchObject({ code: "missingDependency", category: "missingDependency", retryable: false });
      expect(je.message).toMatch(/^Turning a picture into 3D needs the Meshy asset provider \(ASSET_PROVIDER=meshy\)/);
    }
    expect(fake.posts).toHaveLength(0);
  });

  it("cancelling deletes a still-pending task and tolerates 409 task_in_progress", async () => {
    const p = provider();
    const client = new MeshyClient({ apiKey: "msy-fixture-key", store: new MemoryTaskStore(), baseUrl: fake.base, fetch: fake.fetch, sleep: noSleep });
    const t = await client.textTo3D({ prompt: "pending thing" }, "k-cancel");
    await database.db.query(`INSERT INTO provider_tasks (id, provider, external_id, job_id, kind, status, request) VALUES ('meshy-job_cancel-a', 'meshy', $1, $2, 'text-to-3d', 'in_progress', '{}')`, [t.id, await ensureJob("job_cancel")]);
    await p.cancelJob("job_cancel");
    expect(fake.tasks.has(t.id)).toBe(false);
    const t2 = await client.textTo3D({ prompt: "running thing" }, "k-cancel-2");
    await client.getTask(t2.id); // now IN_PROGRESS
    await database.db.query(`INSERT INTO provider_tasks (id, provider, external_id, job_id, kind, status, request) VALUES ('meshy-job_cancel2-a', 'meshy', $1, $2, 'text-to-3d', 'in_progress', '{}')`, [t2.id, await ensureJob("job_cancel2")]);
    await expect(p.cancelJob("job_cancel2")).resolves.toBeUndefined();
    expect(fake.tasks.has(t2.id)).toBe(true);
    await expect(client.deleteTask(t2.id)).rejects.toBeInstanceOf(MeshyError);
  });
});

describe("generateModel through the agent (fixture planner + fake Meshy + real worker optimiseModel)", () => {
  it("ingests a generated model, optimises it in the worker, commits it, bills the asset once", async () => {
    const owner = await newGuest(s.baseUrl, "Sculptor");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Gallery" });
    const lm = await landmarks(s, w.body.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 5, lm.spawn[1], lm.spawn[2] + 5];
    const j = await submit(s.baseUrl, owner, w.body.worldId, { prompt: "generate a 3d model of a stone fox statue", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const pv = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["preview", "applied"], 60_000);
    if (pv.status === "preview") expect((await as(s.baseUrl, owner).post(`/api/worlds/${w.body.worldId}/jobs/${j.jobId}/decision`, { decision: "apply" })).status).toBe(200);
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["applied"], 60_000);
    expect(job.provider).toEqual({ name: "fixture" });
    expect(fake.creates).toBe(1);
    expect(fake.posts[0]!.body.prompt).toBe("stone fox statue");
    const st = await stateOf(s, w.body.worldId);
    const root = Object.values(st.state.entities).find((e) => e.parent === null && e.author.jobId === j.jobId)!;
    expect(root.assets.model).toBeTruthy();
    expect(st.assets.some((a) => a.hash === root.assets.model)).toBe(true);
    const rows = await s.db.query<{ category: string; provider: string }>(`SELECT category, provider FROM usage_ledger WHERE job_id = $1`, [j.jobId]);
    expect(rows.rows.filter((r) => r.category.startsWith("asset:"))).toEqual([{ category: "asset:model", provider: "meshy" }]);
  }, 120_000);

  it("an attached reference image goes planner -> generateModel(referenceImage) -> image-to-3D -> commit", async () => {
    const owner = await newGuest(s.baseUrl, "Photographer");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Photo" });
    const lm = await landmarks(s, w.body.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 5, lm.spawn[1], lm.spawn[2] + 5];
    const img = tinyPng();
    const up = await fetch(`${s.baseUrl}/api/worlds/${w.body.worldId}/branches/main/reference-images`, { method: "POST", headers: { authorization: `Bearer ${owner.token}`, "content-type": "image/png" }, body: img });
    expect(up.status).toBe(201);
    const { hash } = (await up.json()) as { hash: string };
    const jobId = createId("job");
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${w.body.worldId}/jobs`, { jobId, worldId: w.body.worldId, branchId: "main", baseRevision: w.body.revision, prompt: "make my picture into a 3d model", selection: selection({ revision: w.body.revision, hit }), referenceImage: hash });
    expect(r.status).toBe(202);
    const pv = await waitJob(s.baseUrl, owner, w.body.worldId, jobId, ["preview", "applied"], 60_000);
    if (pv.status === "preview") expect((await as(s.baseUrl, owner).post(`/api/worlds/${w.body.worldId}/jobs/${jobId}/decision`, { decision: "apply" })).status).toBe(200);
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, jobId, ["applied"], 60_000);
    expect(job.referenceImage).toMatchObject({ hash, mime: "image/png" });
    expect(fake.posts.map((p) => p.path)).toEqual(["/openapi/v2/image-to-3d"]);
    expect(fake.posts[0]!.body.image_url).toBe(`data:image/png;base64,${img.toString("base64")}`);
    const st = await stateOf(s, w.body.worldId);
    const root = Object.values(st.state.entities).find((e) => e.parent === null && e.author.jobId === jobId)!;
    expect(root.assets.model).toBeTruthy();
    // The key and the inline image stay out of logs and the persisted provider task row.
    const rows = await s.db.query<{ r: string }>(`SELECT request::text AS r FROM provider_tasks WHERE job_id = $1`, [jobId]);
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0]!.r).not.toContain("data:");
    expect(rows.rows[0]!.r).not.toContain("msy-fixture-key");
    expect(s.logs.join("\n")).not.toContain("msy-fixture-key");
    expect(s.logs.join("\n")).not.toContain(img.toString("base64"));
  }, 120_000);

  it("a rideable request uses a rigged library prefab instead and says so", async () => {
    const owner = await newGuest(s.baseUrl, "Rider");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Stable" });
    const lm = await landmarks(s, w.body.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 5, lm.spawn[1], lm.spawn[2] + 5];
    const j = await submit(s.baseUrl, owner, w.body.worldId, { prompt: "generate a dragon i can ride", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    const pv = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["preview", "applied"], 60_000);
    if (pv.status === "preview") expect((await as(s.baseUrl, owner).post(`/api/worlds/${w.body.worldId}/jobs/${j.jobId}/decision`, { decision: "apply" })).status).toBe(200);
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["applied"], 60_000);
    expect(fake.creates).toBe(0);
    expect(job.result.notes.join(" ")).toMatch(/can't be ridden/);
    const st = await stateOf(s, w.body.worldId);
    const root = Object.values(st.state.entities).find((e) => e.parent === null && e.author.jobId === j.jobId)!;
    expect(root.assets.prefab?.id).toBeTruthy();
  }, 120_000);
});
