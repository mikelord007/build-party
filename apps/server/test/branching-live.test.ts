/**
 * LIVE Archil run for branching / publishing / alternatives (opt-in: ARCHIL_BRANCH_LIVE=1).
 *
 * parent hash -> named save (CLI checkpoint) -> fork (disk branch from the checkpoint) -> committed
 * edit on the child -> parent unchanged (hash of every root-branch file) -> child loaded in a FRESH
 * server -> import one object child -> parent -> publish -> remix by another user into a NEW disk
 * holding only release files -> alternatives with real `sandbox.fork()` (3 variants).
 *
 * Names start with `bp-test-`; cleanup in finally deletes the whole test disks (branches and
 * checkpoints cannot be deleted individually) and sandboxes, then checks nothing is left.
 * Reads only ARCHIL_* from the repo-root .env; never prints values.
 *
 *   ARCHIL_BRANCH_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/branching-live.test.ts
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { ArchilSandboxProvider, ArchilStorageProvider, archilOptionsFromEnv, createOperationLog } from "@buildparty/archil";
import { builtinRef } from "@buildparty/game-sdk";
import { describe, expect, it } from "vitest";
import { verifyRevisionGraph } from "../src/commit/graph.js";
import { DiskWorldStorage, parseDiskLocator } from "../src/storage/disk-storage.js";
import { as, createTestDatabase, newGuest } from "./helpers.js";
import { type AgentServer, startAgentServer } from "./agents-helpers.js";
import { box, proposal } from "./world-helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../../.env");
const archilEnv: Record<string, string> = {};
if (process.env.ARCHIL_BRANCH_LIVE === "1" && existsSync(ENV_FILE)) {
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const k of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT"]) {
    const v = process.env[k] ?? parsed[k];
    if (v !== undefined) archilEnv[k] = v;
  }
}
const LIVE = process.env.ARCHIL_BRANCH_LIVE === "1" && !!archilEnv.ARCHIL_API_KEY && !!archilEnv.ARCHIL_REGION;
const RUN = randomBytes(3).toString("hex");
const PREFIX = `bp-test-br${RUN}-`;

function testStorage(): DiskWorldStorage {
  const opts = archilOptionsFromEnv(archilEnv as NodeJS.ProcessEnv);
  const s = new DiskWorldStorage(new ArchilStorageProvider({ ...opts, log: createOperationLog(), checkpointer: { namePrefix: `${PREFIX}ck`, keepWarmMs: 0 } }), opts.region);
  const create = s.storage.createDisk.bind(s.storage);
  (s.storage as { createDisk: typeof create }).createDisk = (name: string, ...rest: unknown[]) => create(`${PREFIX}${name.replace(/^bp-/, "")}`.slice(0, 63), ...(rest as []));
  return s;
}

async function withHost<T>(s: AgentServer, worldId: string, fn: (h: Awaited<ReturnType<AgentServer["world"]["services"]["registry"]["acquire"]>>) => Promise<T>): Promise<T> {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    await host.service.drain();
    return await fn(host);
  } finally {
    await s.world.services.registry.release(host);
  }
}

async function commit(s: AgentServer, worldId: string, userId: string, changes: unknown[]) {
  return withHost(s, worldId, async (h) => {
    const [r] = await h.commit([{ ...proposal(worldId, h.service.head.revision, changes), actor: { userId, role: "owner", via: "manual" } } as never]);
    if (!r || r.status !== "committed") throw new Error(`commit failed: ${r?.status}`);
    return r;
  });
}

/** sha256 over every file (key + bytes) of a disk branch (root when `branch` is null). */
async function hashBranch(storage: DiskWorldStorage, diskId: string, branch: string | null): Promise<{ hash: string; files: number }> {
  const ref = branch ? { diskId, branch } : { diskId };
  const list = await storage.storage.list(ref, "", { recursive: true });
  const keys = list.objects.map((o) => o.key).filter((k) => !k.endsWith("/")).sort();
  const h = createHash("sha256");
  for (const k of keys) h.update(k).update("\0").update(await storage.storage.read(ref, k));
  return { hash: h.digest("hex"), files: keys.length };
}

describe.skipIf(!LIVE)("LIVE Archil: saves, forks, import, publish/remix, alternatives", () => {
  it("runs the whole branching path on Archil and cleans up", async () => {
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
    const result: Record<string, unknown> = { run: RUN, region: archilEnv.ARCHIL_REGION, provider: "archil" };
    const steps: string[] = [];
    try {
      a = await t("serverStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { autoStart: false, sandboxNamePrefix: PREFIX } }));
      const owner = await newGuest(a.baseUrl, "Ana");
      const remixer = await newGuest(a.baseUrl, "Remixer");
      const w = await t("worldCreate", () => as(a!.baseUrl, owner).post("/api/worlds", { title: "Live Island" }));
      expect(w.status).toBe(201);
      const worldId = w.body.worldId as string;
      await t("parentEdit", () => commit(a!, worldId, owner.userId, [{ op: "add", entity: { ...box("tower", [6, 10, 6], "#AA0000"), behaviours: [{ key: "spin", ref: builtinRef("spin"), params: {}, enabled: true }] } }]));
      const parentDisk = (await database.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [worldId])).rows[0]!.d;

      // 1. Named save (provider checkpoint).
      const save = await t("namedSave", () => as(a!.baseUrl, owner).post(`/api/worlds/${worldId}/saves`, { label: "Live save" }));
      expect(save.status).toBe(201);
      result.save = { provider: save.body.save.provider, revision: save.body.save.revision, checkpointTimings: save.body.save.timings };
      steps.push("save");

      // 2. Fork (branch from the checkpoint; identity verified by the manifest hash).
      const fork = await t("fork", () => as(a!.baseUrl, owner).post(`/api/worlds/${worldId}/fork`, { saveId: save.body.save.saveId }));
      expect(fork.status).toBe(201);
      const forkId = fork.body.worldId as string;
      expect(fork.body.storage).toMatchObject({ provider: "archil", mode: "branch" });
      result.fork = { storage: fork.body.storage, timings: fork.body.timings };
      steps.push("fork");
      const parentBefore = await t("parentHash", () => hashBranch(a!.world.services.storage as DiskWorldStorage, parentDisk, null));

      // 3. Committed edit on the child; parent unchanged.
      const childEdit = await t("childCommit", () => commit(a!, forkId, owner.userId, [{ op: "add", entity: box("fork-marker", [-8, 10, -8], "#00AA00") }]));
      const parentAfter = await t("parentHashAgain", () => hashBranch(a!.world.services.storage as DiskWorldStorage, parentDisk, null));
      expect(parentAfter).toEqual(parentBefore);
      result.parentUnchanged = { files: parentBefore.files, hash: parentBefore.hash.slice(0, 16) };
      steps.push("parentUnchanged");

      // 4. Fresh server: child loadable from its branch.
      await t("serverStop", () => a!.stop());
      a = null;
      b = await t("freshServerStart", () => startAgentServer({ env, database, storage: testStorage(), agents: { autoStart: false, sandboxNamePrefix: PREFIX } }));
      const child = await t("freshChildLoad", () => withHost(b!, forkId, async (h) => ({ head: h.service.head, ids: Object.keys(h.service.state.entities) })));
      expect(child.head.manifestHash).toBe(childEdit.manifestHash);
      expect(child.ids).toContain("fork-marker");
      const childGraph = await verifyRevisionGraph(b.world.services.storage.open((await database.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [forkId])).rows[0]!.d), child.head.revisionId!);
      expect(childGraph.errors).toEqual([]);
      steps.push("freshLoad");

      // 5. Import one object child -> parent.
      const imp = await t("import", () => as(b!.baseUrl, owner).post(`/api/worlds/${worldId}/import`, { source: { worldId: forkId, revision: child.head.revision }, entityIds: ["fork-marker"], target: { position: [-14, 0, 14] } }));
      expect(imp.status).toBe(201);
      result.import = { blobs: imp.body.import.blobs.length, entities: imp.body.import.entityIds.length, appliedRevision: imp.body.import.appliedRevision };
      steps.push("import");

      // 6. Publish, then remix as another user into a NEW disk.
      const pub = await t("publish", () => as(b!.baseUrl, owner).post(`/api/worlds/${worldId}/releases`, { title: "Live Island", visibility: "public", remixAllowed: true }));
      expect(pub.status).toBe(201);
      const releaseId = pub.body.release.releaseId as string;
      result.publish = { files: pub.body.release.files, bytes: pub.body.release.bytes, timings: pub.body.timings };
      const rm = await t("remix", () => as(b!.baseUrl, remixer).post(`/api/releases/${releaseId}/remix`, {}));
      expect(rm.status).toBe(201);
      expect(rm.body.storage.mode).toBe("copy");
      const remixDisk = (await database.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [rm.body.worldId])).rows[0]!.d;
      expect(parseDiskLocator(remixDisk).branch).toBeNull();
      expect(remixDisk).not.toBe(parentDisk);
      const remixFiles = await b.world.services.storage.storage.list({ diskId: remixDisk }, "", { recursive: true });
      const keys = remixFiles.objects.map((o) => o.key);
      const sourceRevs = await database.db.query<{ id: string }>(`SELECT id FROM revisions WHERE world_id = $1`, [worldId]);
      for (const r of sourceRevs.rows) expect(keys.some((k) => k.includes(r.id))).toBe(false);
      expect(keys.some((k) => k.startsWith("saves/"))).toBe(false);
      const remixHead = await withHost(b, rm.body.worldId, async (h) => ({ head: h.service.head, ids: Object.keys(h.service.state.entities) }));
      expect(remixHead.ids).toContain("tower");
      const remixGraph = await verifyRevisionGraph(b.world.services.storage.open(remixDisk), remixHead.head.revisionId!);
      expect(remixGraph.errors).toEqual([]);
      result.remix = { files: keys.length, timings: rm.body.timings };
      steps.push("publishRemix");

      // 7. Alternatives with real sandbox.fork() (3 variants).
      const alt = await t("alternativesStart", () => as(b!.baseUrl, owner).post(`/api/worlds/${worldId}/alternatives`, { kind: "castle", count: 3, target: { position: [20, 0, -20] }, confirmHighCost: true }));
      expect(alt.status).toBe(202);
      const setId = alt.body.set.setId as string;
      await t("alternativesRun", () => b!.world.branching.alternatives.settle(setId));
      const set = (await as(b.baseUrl, owner).get(`/api/alternatives/${setId}`)).body.set;
      result.alternatives = {
        status: set.status,
        fanout: set.fanout,
        variants: set.variants.map((v: Record<string, unknown>) => ({ style: v.style, status: v.status, ms: v.ms, sandbox: v.sandbox, error: v.error })),
        stats: b.world.branching.alternatives.stats,
      };
      expect(set.fanout.mode).toBe("archil-fork");
      expect(set.variants.filter((v: { status: string }) => v.status === "ready").length).toBe(3);
      expect(new Set(set.variants.map((v: { modelHash: string }) => v.modelHash)).size).toBe(3);
      const ch = await t("alternativesChoose", () => as(b!.baseUrl, owner).post(`/api/alternatives/${setId}/choose`, { index: 0 }));
      expect(ch.status).toBe(200);
      steps.push("alternatives");
    } finally {
      result.steps = steps;
      if (a) await a.stop().catch(() => undefined);
      if (b) await b.stop().catch(() => undefined);
      const opts = archilOptionsFromEnv(archilEnv as NodeJS.ProcessEnv);
      const storage = new ArchilStorageProvider({ ...opts, checkpointer: false });
      const sandboxes = new ArchilSandboxProvider({ client: storage.client });
      let disks = await storage.listDisks(PREFIX);
      let sbx = (await sandboxes.listByNamePrefix(PREFIX)).filter((x) => x.status !== "deleted" && x.status !== "deleting");
      result.cleanupFound = { disks: disks.length, sandboxes: sbx.length };
      const t0 = Date.now();
      for (let i = 0; i < 12 && (disks.length || sbx.length); i++) {
        for (const x of sbx) await sandboxes.destroy(x.id).catch(() => undefined);
        // Whole-disk delete: removes its branches and checkpoints with it.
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
      const out = path.resolve(here, "../test-results/branching-live.json");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString(), ...result }, null, 2));
      expect(disks).toEqual([]);
      expect(sbx).toEqual([]);
    }
  }, 2_400_000);
});
