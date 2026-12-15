/**
 * Livepeer adapter contract tests against a FAKE Livepeer MCP tool surface (labelled fixtures; no
 * live calls, no tokens). The fake answers in the shapes recorded from the 2026-12-14 test run
 * (submit_plan / start_run / get_run / get_asset / run finish); cancel_run is the inferred shape.
 * Asset URLs stay https://storage.googleapis.com/... so the real host guard runs; an injected fetch
 * serves the fixture GLB.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolError } from "../src/ai/provider.js";
import { buildGlb } from "../src/assets-provider/glb.js";
import { LivepeerAssetProvider, LIVEPEER_DEFAULTS, modelDisplayName, type LivepeerSettings } from "../src/assets-provider/livepeer/provider.js";
import { LivepeerError, type LivepeerTools } from "../src/assets-provider/livepeer/mcp.js";
import { MemoryLivepeerStore, PgLivepeerStore, type LivepeerRunRecord } from "../src/assets-provider/livepeer/store.js";
import { createTestDatabase } from "./helpers.js";

/** FIXTURE: unit cube GLB (12 triangles). */
function cubeGlb(): Uint8Array {
  const pos = new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, -0.5, -0.5, 1, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0.5, -0.5, 1, 0.5]);
  const ind = new Uint16Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3]);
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
    },
    bin,
  );
}

const HASH = "a".repeat(64);
const ASSET_URL = "https://storage.googleapis.com/fixture-bucket/assets/model.glb?X-Goog-Signature=fixture";

interface Script {
  priceUsd?: string;
  /** get_run answers before the run is done (then done). Infinity = never finishes. */
  pollsUntilDone?: number;
  fail?: boolean;
}

/** FAKE Livepeer tools (records every call; start_run is the only "spending" call). */
class FakeTools implements LivepeerTools {
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  private polls = 0;
  constructor(public script: Script = {}) {}
  count(name: string, action?: string) {
    return this.calls.filter((c) => c.name === name && (!action || c.args["action"] === action)).length;
  }
  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ name, args });
    switch (name) {
      case "submit_plan":
        return { run_id: "run_fixture_1", data: { total_usd: this.script.priceUsd ?? "0.22", plan_hash: HASH, steps: [{ eta_seconds: 120 }] } };
      case "start_run":
        return { run: { phase: "running" } };
      case "get_run": {
        const n = this.polls++;
        if (this.script.fail) return { run: { phase: "failed" }, data: { failed: 1, spent_usd: "0", slots: [{ state: "failed", error: "fixture failure" }] } };
        const done = n >= (this.script.pollsUntilDone ?? 1);
        return done ? { run: { phase: "done" }, data: { spent_usd: "0.22", slots: [{ state: "done", asset_id: "ast_fixture" }] } } : { run: { phase: "running" }, data: { slots: [{ state: "running", eta_seconds: 90 }] } };
      }
      case "get_asset":
        return { data: { asset: { id: "ast_fixture", output: ASSET_URL, cost_usd: "0.22" } } };
      case "run":
      case "cancel_run":
        return { ok: true };
      default:
        throw new LivepeerError("tool", `unknown tool ${name}`, name);
    }
  }
  async close() {}
}

const glb = cubeGlb();
const fakeFetch: typeof fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://storage.googleapis.com/")) throw new Error(`unexpected fetch ${url}`);
  return new Response(Buffer.from(glb), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(glb.byteLength) } });
};

function provider<S extends MemoryLivepeerStore | PgLivepeerStore = MemoryLivepeerStore>(o: { tools: FakeTools; store?: S; settings?: Partial<LivepeerSettings>; now?: () => number; signedIn?: boolean }) {
  const store = (o.store ?? new MemoryLivepeerStore()) as S;
  const p = new LivepeerAssetProvider({
    settings: { ...LIVEPEER_DEFAULTS, ...o.settings },
    tools: o.tools,
    store,
    signIn: () => (o.signedIn === false ? { state: "missing" } : { state: "connected", expiresAt: null, refreshable: true }),
    fetch: fakeFetch,
    sleep: async () => undefined,
    random: () => 0.5,
    pollBaseMs: 1,
    pollMaxMs: 2,
    reserveMs: 0,
    ...(o.now ? { now: o.now } : {}),
  });
  return { p, store };
}

const req = (stepId = "s1", o: { deadlineAt?: number; userId?: string } = {}) => ({ jobId: "job_fixture", stepId, userId: o.userId ?? "usr_a", prompt: "a red farm tractor", deadlineAt: o.deadlineAt ?? Date.now() + 15 * 60_000 });

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e.code;
    throw e;
  }
  throw new Error("expected a ToolError");
}

describe("livepeer adapter (fake MCP)", () => {
  it("success: plan -> start with the per-build cap -> poll -> download -> finish", async () => {
    const tools = new FakeTools({ pollsUntilDone: 2 });
    const { p, store } = provider({ tools });
    const progress: string[] = [];
    const m = await p.generateModel({ ...req(), onProgress: (_f, l) => progress.push(l) });
    expect(m.provider).toBe("livepeer");
    expect(m.report.ok).toBe(true);
    expect(m.costUsd).toBeCloseTo(0.22);
    expect(tools.count("start_run")).toBe(1);
    expect(tools.calls.find((c) => c.name === "start_run")!.args).toMatchObject({ run_id: "run_fixture_1", cap_usd: "0.50", plan_hash: HASH });
    expect(tools.count("run", "finish")).toBe(1);
    const sp = tools.calls.find((c) => c.name === "submit_plan")!.args as { request_key: string; plan: { steps: Array<{ input: { model_override: string } }> } };
    expect(sp.request_key).toMatch(/^bp-[0-9a-f]{48}$/);
    expect(sp.plan.steps[0]!.input.model_override).toBe("tripo-t3d");
    expect([...store.records.values()][0]!.state).toBe("downloaded");
    // Player-facing progress names the model, never the gateway.
    expect(progress.some((l) => /^Tripo is (making|finishing|getting ready)/.test(l))).toBe(true);
    expect(progress.join(" ")).not.toMatch(/livepeer/i);
    // Same job step again: no second plan, no second spend.
    await p.generateModel(req());
    expect(tools.count("start_run")).toBe(1);
    expect(tools.count("submit_plan")).toBe(1);
  });

  it("logs every step at info level, with the host and byte counts but never the signed URL", async () => {
    const tools = new FakeTools({ pollsUntilDone: 2 });
    const lines: Array<{ msg: string; data: Record<string, unknown> }> = [];
    const p = new LivepeerAssetProvider({
      settings: LIVEPEER_DEFAULTS,
      tools,
      store: new MemoryLivepeerStore(),
      signIn: () => ({ state: "connected", expiresAt: null, refreshable: true }),
      fetch: fakeFetch,
      sleep: async () => undefined,
      random: () => 0.5,
      pollBaseMs: 1,
      pollMaxMs: 2,
      reserveMs: 0,
      log: (msg, data) => lines.push({ msg, data: data ?? {} }),
    });
    await p.generateModel(req());
    const msgs = lines.map((l) => l.msg);
    for (const m of ["livepeer plan priced", "livepeer run started", "livepeer run status", "livepeer run done", "livepeer model downloaded", "livepeer run finished"]) expect(msgs, m).toContain(m);
    expect(lines.find((l) => l.msg === "livepeer model downloaded")!.data).toMatchObject({ host: "storage.googleapis.com", bytes: glb.byteLength });
    expect(JSON.stringify(lines)).not.toMatch(/https?:\/\/|Signature|fixture-bucket/);
    // Refusals are logged too.
    const over: string[] = [];
    const p2 = new LivepeerAssetProvider({ settings: LIVEPEER_DEFAULTS, tools: new FakeTools({ priceUsd: "0.80" }), store: new MemoryLivepeerStore(), signIn: () => ({ state: "connected", expiresAt: null, refreshable: true }), fetch: fakeFetch, sleep: async () => undefined, log: (msg) => over.push(msg) });
    expect(await codeOf(p2.generateModel(req()))).toBe("providerPriceTooHigh");
    expect(over).toContain("livepeer refused: price above per-build cap");
    expect(over).toContain("livepeer run failed");
  });

  it("over-cap price: refused before any spending call", async () => {
    const tools = new FakeTools({ priceUsd: "0.80" });
    const { p, store } = provider({ tools });
    expect(await codeOf(p.generateModel(req()))).toBe("providerPriceTooHigh");
    expect(tools.count("start_run")).toBe(0);
    expect([...store.records.values()][0]!.state).toBe("refused");
  });

  it("failure: terminal for the step, finished as failed, never retried", async () => {
    const tools = new FakeTools({ fail: true });
    const { p } = provider({ tools });
    expect(await codeOf(p.generateModel(req()))).toBe("providerTaskFailed");
    expect(tools.count("run", "finish")).toBe(1);
    expect(await codeOf(p.generateModel(req()))).toBe("providerTaskFailed");
    expect(tools.count("start_run")).toBe(1);
  });

  it("timeout: cancels the run and reports providerTimeout", async () => {
    const tools = new FakeTools({ pollsUntilDone: Infinity });
    let t = Date.parse("2026-12-14T12:00:00Z");
    const { p, store } = provider({ tools, settings: { timeoutMs: 60_000 }, now: () => (t += 5_000) });
    expect(await codeOf(p.generateModel(req("s1", { deadlineAt: t + 3_600_000 })))).toBe("providerTimeout");
    expect(tools.count("cancel_run")).toBe(1);
    expect([...store.records.values()][0]!.state).toBe("cancelled");
  });

  it("resume after restart: a recorded running run is polled, not paid again", async () => {
    const store = new MemoryLivepeerStore();
    const first = new FakeTools({ pollsUntilDone: Infinity });
    const a = provider({ tools: first, store });
    const ctl = new AbortController();
    // "Crash" mid-poll: abort after the run started.
    const run = a.p.generateModel({ ...req(), signal: ctl.signal, onProgress: (f) => f > 0.05 && ctl.abort() });
    expect(await codeOf(run)).toBe("cancelled");
    expect(first.count("start_run")).toBe(1);
    const rec = [...store.records.values()][0]!;
    expect(rec.state).toBe("running");
    // New process, same store.
    const second = new FakeTools({ pollsUntilDone: 0 });
    const b = provider({ tools: second, store });
    const m = await b.p.generateModel(req());
    expect(m.report.ok).toBe(true);
    expect(second.count("submit_plan")).toBe(0);
    expect(second.count("start_run")).toBe(0);
    expect(second.count("get_run")).toBeGreaterThan(0);
  });

  it("daily cap: unavailable with the paused reason (the step falls back to composeShapes)", async () => {
    const store = new MemoryLivepeerStore();
    const now = Date.now();
    // Today's budget already holds $4.80 of started runs: one more $0.50 cap would cross $5.
    const spent: LivepeerRunRecord = { key: "k-old", jobId: "job_old", userId: "usr_b", requestKey: "bp-old", kind: "text", model: "tripo-t3d", state: "downloaded", totalUsd: 4.8, costUsd: 4.8, startedAt: now, createdAt: now, updatedAt: now };
    await store.put(spent);
    const tools = new FakeTools();
    const { p } = provider({ tools, store });
    const av = await p.availability("usr_a");
    expect(av).toMatchObject({ textTo3D: false, reason: "dailyCap" });
    expect(av.message).not.toMatch(/livepeer/i);
    expect(await codeOf(p.generateModel(req()))).toBe("providerBudget");
    expect(tools.calls).toHaveLength(0);
  });

  it("per-user daily count and missing sign-in", async () => {
    const tools = new FakeTools({ pollsUntilDone: 0 });
    const { p } = provider({ tools, settings: { dailyGenerationsPerUser: 1 } });
    await p.generateModel(req("s1"));
    expect(await p.availability("usr_a")).toMatchObject({ textTo3D: false, reason: "userCount" });
    expect(await p.availability("usr_b")).toMatchObject({ textTo3D: true, modelName: "Tripo" });
    const signedOut = provider({ tools: new FakeTools(), signedIn: false });
    expect(await signedOut.p.availability("usr_a")).toMatchObject({ textTo3D: false, reason: "signin" });
    expect(await codeOf(signedOut.p.generateModel(req()))).toBe("providerNotSignedIn");
  });

  it("model display names", () => {
    expect(modelDisplayName("tripo-t3d")).toBe("Tripo");
    expect(modelDisplayName("tripo-p1-t3d")).toBe("Tripo");
    expect(modelDisplayName("tripo-i3d")).toBe("Tripo");
    expect(modelDisplayName("rodin-gen2")).toBe("Rodin");
    expect(modelDisplayName("meshy-6")).toBe("Meshy");
  });
});

describe("livepeer store (Postgres provider_tasks)", () => {
  let t: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    t = await createTestDatabase({ migrate: true });
  });
  afterAll(async () => {
    await t?.drop();
  });

  it("persists records, reserves against the daily cap and survives a new store instance", async () => {
    const store = new PgLivepeerStore(t.db, { linkJobs: false });
    const tools = new FakeTools({ pollsUntilDone: 0 });
    const { p } = provider({ tools, store, settings: { dailyCapUsd: 0.6 } });
    await p.generateModel(req("s1"));
    const again = new PgLivepeerStore(t.db, { linkJobs: false });
    const u = await again.usage("usr_a");
    expect(u).toMatchObject({ runs: 1, userCount: 1 });
    expect(u.spentUsd).toBeCloseTo(0.22);
    // $0.22 spent + $0.50 cap > $0.60: the next build is refused before start_run.
    expect(await codeOf(p.generateModel(req("s2")))).toBe("providerBudget");
    expect(tools.count("start_run")).toBe(1);
  });
});
