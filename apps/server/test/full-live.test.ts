/**
 * LIVE proof, Claude + Archil together (opt-in: FULL_LIVE=1; modest spend, run once).
 *
 * STORAGE_PROVIDER=archil + AI_PROVIDER=anthropic: create a world, "Build a castle on that hill" with
 * a frozen selection on the hilltop -> Claude plans -> the worker job runs in an Archil sandbox with
 * the world disk mounted read-only -> artifacts imported onto the Archil world disk -> revision
 * committed. Then a dragon is added, then "add a working drawbridge and raise it when the dragon
 * comes close"; then two towers by the gate and "make only the left one blue" (checked against the
 * frozen viewer pose). Sandboxes are stopped/destroyed, the world is reloaded in a FRESH server and
 * manifest / asset / behaviour hashes and authorship are compared.
 *
 * Tiny resources, every Archil name starts with `bp-test-`, cleanup in finally, and the account is
 * checked for leftovers. Reads only ARCHIL_* and ANTHROPIC_API_KEY from the repo-root .env and never
 * prints values. Writes apps/server/test-results/full-live.json (timings + token usage).
 *
 *   FULL_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/full-live.test.ts
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { ArchilSandboxProvider, ArchilStorageProvider, archilOptionsFromEnv, createOperationLog } from "@buildparty/archil";
import { worldTransform } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { as, createTestDatabase, type Guest, newGuest } from "./helpers.js";
import { type AgentServer, landmarks, selection, startAgentServer, stateOf, submit } from "./agents-helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../../.env");
const liveEnv: Record<string, string> = {};
if (process.env.FULL_LIVE === "1" && existsSync(ENV_FILE)) {
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const k of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT", "ANTHROPIC_API_KEY"]) {
    const v = process.env[k] ?? parsed[k];
    if (v !== undefined) liveEnv[k] = v;
  }
}
const LIVE = process.env.FULL_LIVE === "1" && !!liveEnv.ARCHIL_API_KEY && !!liveEnv.ARCHIL_REGION && !!liveEnv.ANTHROPIC_API_KEY;
const RUN = randomBytes(3).toString("hex");
const PREFIX = `bp-test-fl${RUN}-`;
/**
 * Production job-lease TTL (JOB_LEASE_TTL_SEC default 30). The agent test harness uses 3 s for its
 * crash/takeover tests; with multi-round Claude planning on a loaded machine a 3 s lease was reaped
 * mid-plan (`workerLost`) in the first live attempt, so the live proof runs production semantics.
 */
const LEASE_MS = 30_000;

function archilEnv(): NodeJS.ProcessEnv {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(liveEnv)) if (k.startsWith("ARCHIL_")) e[k] = v;
  return e as NodeJS.ProcessEnv;
}

/** Archil storage whose world disks carry the test prefix (cleanup can find them). */
function testStorage(): DiskWorldStorage {
  const opts = archilOptionsFromEnv(archilEnv());
  const s = new DiskWorldStorage(new ArchilStorageProvider({ ...opts, log: createOperationLog(), checkpointer: false }), opts.region);
  const create = s.storage.createDisk.bind(s.storage);
  (s.storage as { createDisk: typeof create }).createDisk = (name: string, ...rest: unknown[]) => create(`${PREFIX}${name.replace(/^bp-/, "")}`.slice(0, 63), ...(rest as []));
  return s;
}

const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
type V3 = [number, number, number];

async function finalJob(s: AgentServer, g: Guest, worldId: string, jobId: string, timeoutMs = 600_000) {
  const t0 = Date.now();
  for (;;) {
    const job = (await as(s.baseUrl, g).get(`/api/worlds/${worldId}/jobs/${jobId}`)).body.job;
    if (job.status === "preview") await as(s.baseUrl, g).post(`/api/worlds/${worldId}/jobs/${jobId}/decision`, { decision: "apply" });
    else if (["applied", "failed", "cancelled", "conflict"].includes(job.status) || job.waitingOn === "clarification") return { job, wallMs: Date.now() - t0, timedOut: false };
    if (Date.now() - t0 > timeoutMs) return { job, wallMs: Date.now() - t0, timedOut: true };
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Behaviour refs used by the world, with the hash of the blob actually stored on the disk. */
async function behaviourHashes(st: Awaited<ReturnType<typeof stateOf>>) {
  const refs = new Set<string>();
  for (const e of Object.values(st.state.entities)) for (const b of e.behaviours) refs.add(b.ref);
  const out: Record<string, string> = {};
  for (const r of [...refs].sort()) out[r] = sha(await st.disk.getBlob(r));
  return out;
}

function authorship(st: Awaited<ReturnType<typeof stateOf>>) {
  const out: Record<string, string> = {};
  for (const e of Object.values(st.state.entities).sort((a, b) => (a.id < b.id ? -1 : 1))) out[e.id] = `${e.author.userId}/${e.author.via}/${e.author.jobId ?? "-"}`;
  return out;
}

describe.skipIf(!LIVE)("FULL LIVE: Claude plans, Archil sandbox builds, Archil disk stores, fresh server reloads", () => {
  it("castle on the hill, dragon, drawbridge raised by the dragon, left tower blue; reload identical", async () => {
    const timings: Record<string, number> = {};
    const t = async <T>(name: string, f: () => Promise<T>) => {
      const t0 = Date.now();
      try {
        return await f();
      } finally {
        timings[name] = Date.now() - t0;
      }
    };
    const database = await createTestDatabase();
    const env = { STORAGE_PROVIDER: "archil", AI_PROVIDER: "anthropic", ...liveEnv };
    let a: AgentServer | null = null;
    let b: AgentServer | null = null;
    const jobs: unknown[] = [];
    const result: Record<string, unknown> = { run: RUN, region: liveEnv.ARCHIL_REGION, storage: "archil", ai: "anthropic" };
    try {
      a = await t("serverStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { sandboxNamePrefix: PREFIX, leaseTtlMs: LEASE_MS } }));
      const s = a;
      const owner = await newGuest(s.baseUrl, "Live");
      const w = await t("worldCreate", () => as(s.baseUrl, owner).post("/api/worlds", { title: "Full live" }));
      expect(w.status).toBe(201);
      const worldId = w.body.worldId as string;
      const lm = await landmarks(s, worldId);
      expect(lm.hilltop).toBeTruthy();
      const hill = lm.hilltop as V3;
      // Viewer stands south of the hill looking north (+Z).
      const player = { position: [hill[0], hill[1], hill[2] - 50] as V3, facingYawDeg: 0 };

      // Spend guard: stop before the next prompt once this attempt's Claude spend passes the budget.
      const SPEND_CAP_USD = 0.3;
      let spentUsd = 0;
      const run = async (label: string, prompt: string, sel: unknown) => {
        if (spentUsd > SPEND_CAP_USD) {
          result.stoppedBySpendGuard = { beforeStep: label, spentUsd };
          throw new Error(`spend guard: $${spentUsd.toFixed(3)} > $${SPEND_CAP_USD} before "${label}"`);
        }
        const head = (await stateOf(s, worldId)).head.revision;
        const t0 = Date.now();
        const j = await submit(s.baseUrl, owner, worldId, { prompt, selection: sel, baseRevision: head });
        expect(j.r.status).toBe(202);
        const { job, wallMs, timedOut } = await finalJob(s, owner, worldId, j.jobId);
        const rows = (await s.db.query<{ category: string; input_tokens: string; output_tokens: string; estimated_cost_micros: string }>(`SELECT category, input_tokens, output_tokens, estimated_cost_micros FROM usage_ledger WHERE job_id = $1 ORDER BY category`, [j.jobId])).rows;
        const rec = {
          label,
          prompt,
          status: job.status,
          timedOut,
          error: job.error ? { code: job.error.code, message: String(job.error.message).slice(0, 300) } : null,
          provider: job.provider,
          planner: job.planner ? { model: job.planner.model, latencyMs: job.planner.latencyMs, firstTokenMs: job.planner.firstTokenMs, toolRounds: job.planner.toolRounds, toolCalls: job.planner.toolCalls, usage: job.planner.usage, repairs: (job.planner.repairs ?? []).map((r: any) => ({ code: r.code, action: r.action })) } : null,
          steps: job.plan?.steps?.map((x: any) => `${x.id}:${x.tool}`) ?? [],
          stepStatus: (job.steps ?? []).map((x: any) => `${x.key}:${x.status}`),
          timeToFirstVisibleMs: job.result?.firstVisibleMs ?? null,
          wallMs,
          submitToDoneMs: Date.now() - t0,
          usageLedger: rows.map((r) => ({ category: r.category, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), costUsd: Number(r.estimated_cost_micros) / 1e6 })),
        };
        jobs.push(rec);
        spentUsd += rec.usageLedger.reduce((n, u) => n + u.costUsd, 0);
        timings[`job:${label}`] = Date.now() - t0;
        return { job, jobId: j.jobId };
      };

      // 1. Castle on the hill (frozen selection on the hilltop).
      const castle = await run("castle", "Build a castle on that hill", selection({ revision: w.body.revision, hit: hill, player }));
      expect(castle.job.status).toBe("applied");
      const ws = s.world.agents!.workspaces;
      expect(ws.mode).toBe("archil");
      let st = await stateOf(s, worldId);
      const castleRoots = Object.values(st.state.entities).filter((e) => e.author.jobId === castle.jobId && e.parent === null);
      expect(castleRoots.length).toBeGreaterThan(0);
      result.castle = { revision: st.head.revision, roots: castleRoots.map((e) => ({ id: e.id, type: e.type, position: worldTransform(st.state, e.id).position })), terrainEdits: st.state.terrain.edits.length };

      // 2. A dragon, then the drawbridge raised when the dragon comes close.
      const dragon = await run("dragon", "add a dragon flying near the castle", selection({ revision: st.head.revision, player }));
      expect(dragon.job.status).toBe("applied");
      st = await stateOf(s, worldId);
      const castleSel = castleRoots.map((e) => ({ id: e.id, version: st.state.entities[e.id]!.version }));
      const bridge = await run("drawbridge", "add a working drawbridge and raise it when the dragon comes close", selection({ revision: st.head.revision, selected: castleSel, player }));
      expect(bridge.job.status).toBe("applied");
      st = await stateOf(s, worldId);
      const withBehaviours = Object.values(st.state.entities).filter((e) => e.behaviours.length > 0);
      result.behaviours = withBehaviours.map((e) => ({ id: e.id, type: e.type, keys: e.behaviours.map((x) => x.key) }));
      expect(withBehaviours.length).toBeGreaterThan(0);

      // 3. Two towers by the gate, then only the LEFT one blue (relative to the frozen viewer pose).
      const towersJob = await run("towers", "put two little towers beside the gate but leave room for horses", selection({ revision: st.head.revision, player }));
      expect(towersJob.job.status).toBe("applied");
      st = await stateOf(s, worldId);
      // composePrefab makes ONE composite root whose parts are the towers (as in agents-gameplay.test.ts);
      // a plan that placed separate roots is accepted too.
      const towerRoots = Object.values(st.state.entities).filter((e) => e.author.jobId === towersJob.jobId && e.parent === null);
      let towerParts = Object.values(st.state.entities).filter((e) => e.parent !== null && towerRoots.some((r) => r.id === e.parent));
      if (towerParts.length > 2 && towerParts.filter((e) => /tower/i.test(`${e.name} ${e.tags.join(" ")}`)).length >= 2) towerParts = towerParts.filter((e) => /tower/i.test(`${e.name} ${e.tags.join(" ")}`));
      const towers = towerParts.length >= 2 ? towerParts : towerRoots;
      result.towerRoots = towerRoots.map((e) => ({ id: e.id, name: e.name }));
      result.towers = towers.map((e) => ({ id: e.id, name: e.name, colour: e.material.baseColour, position: worldTransform(st.state, e.id).position }));
      expect(towers.length).toBeGreaterThanOrEqual(2);
      const pair = towers.slice(0, 2);
      const before = Object.fromEntries(pair.map((e) => [e.id, JSON.stringify(e.material)]));
      const paint = await run("paint-left", "make only the left one blue", selection({ revision: st.head.revision, selected: pair.map((e) => ({ id: e.id, version: e.version })), player }));
      expect(paint.job.status).toBe("applied");
      st = await stateOf(s, worldId);
      // Left as seen by the viewer: forward = viewer -> midpoint, right = (-fz, fx), left = (fz, -fx).
      const p0 = worldTransform(st.state, pair[0]!.id).position, p1 = worldTransform(st.state, pair[1]!.id).position;
      const mid = [(p0[0] + p1[0]) / 2, (p0[2] + p1[2]) / 2];
      const fx = mid[0]! - player.position[0], fz = mid[1]! - player.position[2];
      const leftScore = (p: readonly number[]) => (p[0]! - mid[0]!) * fz + (p[2]! - mid[1]!) * -fx;
      const leftId = leftScore(p0) > leftScore(p1) ? pair[0]!.id : pair[1]!.id;
      const rightId = leftId === pair[0]!.id ? pair[1]!.id : pair[0]!.id;
      const changed = pair.filter((e) => JSON.stringify(st.state.entities[e.id]!.material) !== before[e.id]).map((e) => e.id);
      result.paintLeft = { leftId, rightId, changed, leftMaterial: st.state.entities[leftId]!.material, rightMaterial: st.state.entities[rightId]!.material };
      expect(changed).toEqual([leftId]);

      // Snapshot everything we compare after reload.
      const finalA = await stateOf(s, worldId);
      const assets = finalA.assets.map((x) => x.hash).sort();
      for (const h of assets) expect(sha(await finalA.disk.getBlob(h))).toBe(h);
      const beh = await behaviourHashes(finalA);
      for (const [ref, got] of Object.entries(beh)) {
        expect(got).toBe(ref);
        expect(assets).toContain(ref);
      }
      const auth = authorship(finalA);
      result.revision = finalA.head.revision;
      result.manifestHash = finalA.head.manifestHash;
      result.assetCount = assets.length;
      result.behaviourDocs = Object.keys(beh).length;
      result.workspaces = ws.stats;
      expect(ws.stats.created).toBeGreaterThanOrEqual(1);

      // Stop/destroy sandboxes and the server.
      await t("sandboxStop", () => s.world.agents!.stop({ destroySandboxes: true }));
      await t("serverStop", () => s.stop());
      a = null;

      // Fresh server, fresh storage client, same database: reload and compare.
      b = await t("freshServerStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { autoStart: false, sandboxNamePrefix: PREFIX, leaseTtlMs: LEASE_MS } }));
      const after = await t("freshReload", () => stateOf(b!, worldId));
      expect(after.head.revision).toBe(finalA.head.revision);
      expect(after.head.manifestHash).toBe(finalA.head.manifestHash);
      expect(after.assets.map((x) => x.hash).sort()).toEqual(assets);
      for (const h of assets) expect(sha(await after.disk.getBlob(h))).toBe(h);
      expect(await behaviourHashes(after)).toEqual(beh);
      expect(authorship(after)).toEqual(auth);
      result.reloadIdentical = true;
    } finally {
      if (a) await a.world.agents?.stop({ destroySandboxes: true }).catch(() => undefined);
      if (a) await a.stop().catch(() => undefined);
      if (b) await b.stop().catch(() => undefined);
      // Account hygiene: nothing with this run's prefix may remain.
      const opts = archilOptionsFromEnv(archilEnv());
      const storage = new ArchilStorageProvider({ ...opts, checkpointer: false });
      const sandboxes = new ArchilSandboxProvider({ client: storage.client });
      let disks = await storage.listDisks(PREFIX);
      let sbx = (await sandboxes.listByNamePrefix(PREFIX)).filter((x) => x.status !== "deleted" && x.status !== "deleting");
      const t0 = Date.now();
      for (let i = 0; i < 10 && (disks.length || sbx.length); i++) {
        for (const x of sbx) await sandboxes.destroy(x.id).catch(() => undefined);
        for (const d of disks) await storage.deleteDisk(d.diskId).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 3000));
        disks = await storage.listDisks(PREFIX);
        sbx = (await sandboxes.listByNamePrefix(PREFIX)).filter((x) => x.status !== "deleted" && x.status !== "deleting");
      }
      timings.cleanup = Date.now() - t0;
      await storage.dispose?.();
      await database.drop();
      result.leftovers = { disks: disks.length, sandboxes: sbx.length };
      result.timingsMs = timings;
      result.jobs = jobs;
      const tokens = { input: 0, output: 0, costUsd: 0 };
      for (const j of jobs as Array<{ usageLedger: Array<{ inputTokens: number; outputTokens: number; costUsd: number }> }>) for (const u of j.usageLedger) {
        tokens.input += u.inputTokens;
        tokens.output += u.outputTokens;
        tokens.costUsd += u.costUsd;
      }
      result.totals = tokens;
      const out = path.resolve(here, "../test-results/full-live.json");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString(), note: "Live run: Claude (anthropic) planner + Archil storage and sandbox. Single sample.", ...result }, null, 2));
      expect(disks).toEqual([]);
      expect(sbx).toEqual([]);
    }
  }, 3_600_000);
});
