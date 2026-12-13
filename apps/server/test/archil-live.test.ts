/**
 * LIVE Archil end to end for personal agents (opt-in: ARCHIL_E2E_LIVE=1; small spend).
 *
 * STORAGE_PROVIDER=archil world -> agent prompt (FIXTURE planner, labelled `fixture`; the point
 * here is the storage/sandbox path, not the model) -> worker job runs in an Archil sandbox with the
 * world disk mounted read-only -> outputs imported onto the world disk -> revision committed ->
 * sandbox destroyed -> the world reloaded in a FRESH server and its manifest and asset hashes
 * compared. Tiny resources, every name starts with `bp-test-`, cleanup in finally, and the account
 * is checked for leftovers. Reads only ARCHIL_* from the repo-root .env; never prints values.
 *
 *   ARCHIL_E2E_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/archil-live.test.ts
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { ArchilSandboxProvider, ArchilStorageProvider, archilOptionsFromEnv, createOperationLog } from "@buildparty/archil";
import { describe, expect, it } from "vitest";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { as, createTestDatabase, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../../.env");
const archilEnv: Record<string, string> = {};
if (process.env.ARCHIL_E2E_LIVE === "1" && existsSync(ENV_FILE)) {
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const k of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT"]) {
    const v = process.env[k] ?? parsed[k];
    if (v !== undefined) archilEnv[k] = v;
  }
}
const LIVE = process.env.ARCHIL_E2E_LIVE === "1" && !!archilEnv.ARCHIL_API_KEY && !!archilEnv.ARCHIL_REGION;
const RUN = randomBytes(3).toString("hex");
const PREFIX = `bp-test-ag${RUN}-`;

/** Archil storage whose world disks carry the test prefix (cleanup can find them). */
function testStorage(): DiskWorldStorage {
  const opts = archilOptionsFromEnv(archilEnv as NodeJS.ProcessEnv);
  const s = new DiskWorldStorage(new ArchilStorageProvider({ ...opts, log: createOperationLog(), checkpointer: false }), opts.region);
  const create = s.storage.createDisk.bind(s.storage);
  (s.storage as { createDisk: typeof create }).createDisk = (name: string, ...rest: unknown[]) => create(`${PREFIX}${name.replace(/^bp-/, "")}`.slice(0, 63), ...(rest as []));
  return s;
}

const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

describe.skipIf(!LIVE)("LIVE Archil: agent job in an Archil sandbox, reload in a fresh server", () => {
  it("commits a job built in an Archil sandbox and reloads identical content elsewhere", async () => {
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
    const env = { STORAGE_PROVIDER: "archil", ...archilEnv };
    let a: AgentServer | null = null;
    let b: AgentServer | null = null;
    const result: Record<string, unknown> = { run: RUN, region: archilEnv.ARCHIL_REGION, planner: "fixture (deterministic rules, not a model)" };
    try {
      a = await t("serverStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { sandboxNamePrefix: PREFIX } }));
      const owner = await newGuest(a.baseUrl, "Archil");
      const w = await t("worldCreate", () => as(a!.baseUrl, owner).post("/api/worlds", { title: "Archil agents" }));
      expect(w.status).toBe(201);
      const worldId = w.body.worldId as string;
      const lm = await landmarks(a, worldId);
      const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
      const j = await submit(a.baseUrl, owner, worldId, { prompt: "build a house here", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
      expect(j.r.status).toBe(202);
      const job = await t("jobSubmitToApplied", () => waitJob(a!.baseUrl, owner, worldId, j.jobId, ["applied"], 900_000));
      result.job = { status: job.status, firstVisibleMs: job.result?.firstVisibleMs ?? null, steps: job.steps.map((s: { key: string; status: string }) => `${s.key}:${s.status}`) };
      const ws = a.world.agents!.workspaces;
      expect(ws.mode).toBe("archil");
      result.workspaces = ws.stats;
      expect(ws.stats.created).toBeGreaterThanOrEqual(1);

      const before = await stateOf(a, worldId);
      const roots = Object.values(before.state.entities).filter((e) => e.author.jobId === j.jobId);
      expect(roots.length).toBeGreaterThan(0);
      const assets = before.assets.map((x) => x.hash).sort();
      const blobHashes: Record<string, string> = {};
      for (const h of assets) blobHashes[h] = sha(await before.disk.getBlob(h));
      for (const [h, got] of Object.entries(blobHashes)) expect(got).toBe(h);
      result.revision = before.head.revision;
      result.assetCount = assets.length;

      // Stop and destroy the sandbox, stop the server.
      await t("sandboxDestroy", () => a!.world.agents!.stop({ destroySandboxes: true }));
      await t("serverStop", () => a!.stop());
      a = null;

      // Fresh server, fresh storage client, same database: reload and compare.
      b = await t("freshServerStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { autoStart: false, sandboxNamePrefix: PREFIX } }));
      const after = await t("freshReload", () => stateOf(b!, worldId));
      expect(after.head.revision).toBe(before.head.revision);
      expect(after.head.manifestHash).toBe(before.head.manifestHash);
      expect(after.assets.map((x) => x.hash).sort()).toEqual(assets);
      for (const h of assets) expect(sha(await after.disk.getBlob(h))).toBe(h);
      expect(Object.keys(after.state.entities).sort()).toEqual(Object.keys(before.state.entities).sort());
      result.reloadIdentical = true;
    } finally {
      if (a) await a.world.agents?.stop({ destroySandboxes: true }).catch(() => undefined);
      if (a) await a.stop().catch(() => undefined);
      if (b) await b.stop().catch(() => undefined);
      // Account hygiene: nothing with this run's prefix may remain.
      const opts = archilOptionsFromEnv(archilEnv as NodeJS.ProcessEnv);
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
      const out = path.resolve(here, "../test-results/archil-agents-live.json");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString(), ...result }, null, 2));
      expect(disks).toEqual([]);
      expect(sbx).toEqual([]);
    }
  }, 1_800_000);
});
