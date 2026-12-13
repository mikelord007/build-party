/**
 * LIVE Archil suite. Skipped unless ARCHIL_CONTRACT_LIVE=1. Reads ONLY the ARCHIL_* names from the
 * repo-root .env (other secrets in that file are never loaded); never prints key values.
 * Resources are tiny, named `bp-test-*`, removed in afterAll, and the account is checked for leftovers.
 *
 *   ARCHIL_CONTRACT_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/archil test:live
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ArchilSandboxProvider,
  ArchilStorageProvider,
  WorldDisk,
  archilOptionsFromEnv,
  contentHash,
  createOperationLog,
  importJobOutputs,
  readJobOutputManifest,
  recordOperations,
  type OperationEvent,
} from "../src/index.js";
import { glb, seedRevision, worldIndex } from "./fixtures/world.js";
import { defineStorageContract } from "./storage.contract.js";

const ENV_FILE = fileURLToPath(new URL("../../../.env", import.meta.url));
if (process.env.ARCHIL_CONTRACT_LIVE === "1" && existsSync(ENV_FILE)) {
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const k of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT"]) {
    if (process.env[k] === undefined && parsed[k] !== undefined) process.env[k] = parsed[k];
  }
}
const live = process.env.ARCHIL_CONTRACT_LIVE === "1" && Boolean(process.env.ARCHIL_API_KEY) && Boolean(process.env.ARCHIL_REGION);
const RUN = randomBytes(3).toString("hex");
const PREFIX = "bp-test-";
const LABELS = { "bp-test": RUN };

const log = createOperationLog();
const events: OperationEvent[] = recordOperations(log, 100_000).events;

function summary() {
  const by = new Map<string, number[]>();
  for (const e of events) {
    if (!e.ok) continue;
    const key = e.detail?.label ? `${e.op}[${e.detail.label}]` : e.op;
    by.set(key, [...(by.get(key) ?? []), e.ms]);
  }
  return [...by.entries()]
    .map(([op, ms]) => ({ op, n: ms.length, minMs: Math.min(...ms), medianMs: ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)]!, maxMs: Math.max(...ms) }))
    .sort((a, b) => a.op.localeCompare(b.op));
}

if (!live) {
  describe("Archil live suite", () => {
    it.skip("skipped: set ARCHIL_CONTRACT_LIVE=1 (keys come from the repo-root .env)", () => undefined);
  });
} else {
  const opts = archilOptionsFromEnv();
  const extras: { name: string; value: unknown }[] = [];

  defineStorageContract(
    `Archil ${opts.region} (live)`,
    async () => {
      const provider = new ArchilStorageProvider({
        ...opts,
        log,
        branchNotCommittedRetries: 3,
        checkpointer: { keepWarmMs: 300_000, labels: LABELS, namePrefix: "bp-test-ckpt" },
      });
      return { provider, prefix: PREFIX, cleanup: () => provider.dispose() };
    },
    { timeoutMs: 120_000 },
  );

  describe("Archil sandboxes + WorldDisk + handoff (live)", () => {
    let storage: ArchilStorageProvider;
    let sandboxes: ArchilSandboxProvider;
    let diskId: string | undefined;
    const sandboxIds: string[] = [];
    let wd: WorldDisk;
    let readerId: string;

    beforeAll(async () => {
      storage = new ArchilStorageProvider({ ...opts, log, checkpointer: { labels: LABELS, namePrefix: "bp-test-ckpt" } });
      sandboxes = new ArchilSandboxProvider({ client: storage.client, log, secretValues: [opts.apiKey] });
      diskId = (await storage.createDisk(`${PREFIX}wd-${RUN}`)).diskId;
      wd = new WorldDisk(storage, { diskId });
    }, 180_000);

    afterAll(async () => {
      for (const id of sandboxIds) await sandboxes.destroy(id).catch(() => undefined);
      await storage.dispose();
      if (diskId) await storage.deleteDisk(diskId).catch(() => undefined);
    }, 300_000);

    it("writes a revision, saves (CLI checkpoint in a sandbox), branches from the save and verifies identity", { timeout: 300_000 }, async () => {
      await wd.writeWorldIndex(worldIndex());
      const r = await seedRevision(wd, "rev_1", 1, null);
      const w = await wd.writeRevision(r.manifest, r.operations);
      expect(w.created).toBe(true);
      expect((await wd.verifyRevision("rev_1")).ok).toBe(true);
      const save = await wd.createSave({ checkpointId: `cp-${RUN}`, name: "Live save", revisionId: "rev_1", createdBy: "usr_owner", createdVia: "manual" });
      extras.push({ name: "checkpoint timings (WorldDisk.createSave)", value: save.provider.timings });
      const r2 = await seedRevision(wd, "rev_2", 2, "rev_1");
      await wd.writeRevision(r2.manifest, r2.operations);
      const parentWorld = await storage.read(wd.ref, "world.json");
      const { disk: b, marker } = await wd.branchFromSave(`cp-${RUN}`, `try-${RUN}`);
      expect(marker.manifestHash).toBe(save.manifestHash);
      expect(await b.listRevisions()).toEqual(["rev_1"]);
      expect((await b.verifyRevision("rev_1")).ok).toBe(true);
      await b.putBlob("model", glb("branch-only"));
      expect(await wd.hasBlob(contentHash(glb("branch-only")))).toBe(false);
      expect(await wd.readBranchMarker()).toBeNull();
      expect(Buffer.compare(Buffer.from(await storage.read(wd.ref, "world.json")), Buffer.from(parentWorld))).toBe(0);
      expect(await wd.findOrphans()).toEqual([]);
    });

    it("creates a sandbox with a readOnly world mount; argv exec is injection-proof", { timeout: 180_000 }, async () => {
      const info = await sandboxes.create({
        name: `${PREFIX}sbx-${RUN}`,
        mounts: [{ diskId: diskId!, path: "/mnt/world", readOnly: true }],
        timeoutMs: 900_000,
        onTimeout: "delete",
        labels: LABELS,
        vcpu: 1,
        memoryMiB: 1024,
      });
      readerId = info.id;
      sandboxIds.push(info.id);
      expect(info.status).toBe("running");
      expect(sandboxes.remainingMs(info)).toBeGreaterThan(0);
      const hostile = ["$(id)", "a;echo pwned", "`id`", "it's", "*", "$HOME"];
      const r = await sandboxes.exec(readerId, ["printf", "%s\\n", ...hostile], { timeoutMs: 30_000, maxOutputBytes: 10_000, idempotent: true });
      expect(r).toMatchObject({ status: "exited", exitCode: 0 });
      expect(r.stdout.split("\n").slice(0, -1)).toEqual(hostile);
      const env = await sandboxes.exec(readerId, ["env"], { timeoutMs: 30_000, maxOutputBytes: 100_000, idempotent: true });
      expect(env.stdout).not.toContain(opts.apiKey);
      expect(env.stdout).not.toMatch(/ARCHIL_API_KEY/);
      const cat = await sandboxes.exec(readerId, ["cat", "/mnt/world/world.json"], { timeoutMs: 30_000, maxOutputBytes: 100_000, idempotent: true });
      expect(JSON.parse(cat.stdout).worldId).toBe("wld_test");
      const ro = await sandboxes.exec(readerId, ["touch", "/mnt/world/nope"], { timeoutMs: 30_000, maxOutputBytes: 10_000 });
      expect(ro.exitCode).not.toBe(0);
      await expect(sandboxes.create({ env: { ARCHIL_API_KEY: opts.apiKey } })).rejects.toMatchObject({ code: "Invalid" });
    });

    it("enforces the output cap and the timeout with kill", { timeout: 120_000 }, async () => {
      const cap = await sandboxes.exec(readerId, ["head", "-c", "2000000", "/dev/zero"], { timeoutMs: 60_000, maxOutputBytes: 4096 });
      expect(cap.status).toBe("output-limit");
      expect(cap.truncated).toBe(true);
      const t0 = Date.now();
      const slow = await sandboxes.exec(readerId, ["sleep", "60"], { timeoutMs: 2000, maxOutputBytes: 1000 });
      expect(slow.status).toBe("timeout");
      expect(Date.now() - t0).toBeLessThan(20_000);
      const after = await sandboxes.exec(readerId, ["true"], { timeoutMs: 30_000, maxOutputBytes: 100, idempotent: true });
      expect(after.exitCode).toBe(0);
    });

    it("imports job outputs from /work/jobs/<jobId> in the sandbox (stat-checked, hash-verified, idempotent)", { timeout: 180_000 }, async () => {
      const model = glb("from-sandbox");
      await sandboxes.upload(readerId, "/work/jobs/job_live/out/m.glb", model, { maxBytes: 10_000 });
      const manifest = { schemaVersion: 1, kind: "job-output", jobId: "job_live", files: [{ path: "out/m.glb", sha256: contentHash(model), bytes: model.byteLength, kind: "model" }] };
      await sandboxes.upload(readerId, "/work/jobs/job_live/job-output.json", new TextEncoder().encode(JSON.stringify(manifest)), { maxBytes: 10_000 });
      const source = { kind: "sandbox" as const, provider: sandboxes, sandboxId: readerId };
      const m = await readJobOutputManifest(source, "job_live");
      const r1 = await importJobOutputs(source, m, wd);
      expect(r1.files[0]!.status).toBe("imported");
      const r2 = await importJobOutputs(source, m, wd);
      expect(r2.files[0]!.status).toBe("already-present");
      await sandboxes.exec(readerId, ["ln", "-sf", "/etc/hostname", "/work/jobs/job_live/out/link.glb"], { timeoutMs: 30_000, maxOutputBytes: 1000 });
      const evil = { ...manifest, files: [{ path: "out/link.glb", sha256: contentHash(glb("x")), bytes: 5, kind: "model" }] };
      await expect(importJobOutputs(source, evil, wd)).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("refuses to fork a mounted sandbox; forks an unmounted template and the source leaves pending", { timeout: 240_000 }, async () => {
      await expect(sandboxes.fork(readerId)).rejects.toMatchObject({ code: "Unsupported" });
      const tpl = await sandboxes.create({ name: `${PREFIX}tpl-${RUN}`, timeoutMs: 600_000, onTimeout: "delete", labels: LABELS, vcpu: 1, memoryMiB: 512 });
      sandboxIds.push(tpl.id);
      await sandboxes.exec(tpl.id, ["sh", "-c", "echo template > /root/marker"], { timeoutMs: 30_000, maxOutputBytes: 100, idempotent: true });
      const child = await sandboxes.fork(tpl.id, { name: `${PREFIX}fork-${RUN}`, labels: LABELS });
      sandboxIds.unshift(child.id); // forks must be deleted before their source
      expect(["running", "pending"]).toContain(child.status);
      expect(await sandboxes.status(tpl.id)).not.toBe("pending");
      const got = await sandboxes.exec(child.id, ["cat", "/root/marker"], { timeoutMs: 60_000, maxOutputBytes: 100, idempotent: true });
      expect(got.stdout.trim()).toBe("template");
    });
  });

  describe("account hygiene (live)", () => {
    it("leaves no bp-test disks or sandboxes behind", { timeout: 180_000 }, async () => {
      // Runs after the suites above (file order); give deletions a moment to settle.
      const storage = new ArchilStorageProvider({ ...opts, checkpointer: false });
      const sandboxes = new ArchilSandboxProvider({ client: storage.client });
      let disks = await storage.listDisks(PREFIX);
      let sbx = (await sandboxes.listByNamePrefix(PREFIX)).filter((s) => s.status !== "deleted" && s.status !== "deleting");
      for (let i = 0; i < 10 && (disks.length || sbx.length); i++) {
        for (const s of sbx) await sandboxes.destroy(s.id).catch(() => undefined);
        for (const d of disks) await storage.deleteDisk(d.diskId).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 3000));
        disks = await storage.listDisks(PREFIX);
        sbx = (await sandboxes.listByNamePrefix(PREFIX)).filter((s) => s.status !== "deleted" && s.status !== "deleting");
      }
      const out = fileURLToPath(new URL("../test-results/", import.meta.url));
      mkdirSync(out, { recursive: true });
      const failures = events.filter((e) => !e.ok).map((e) => ({ op: e.op, error: e.error, target: e.target, ms: e.ms }));
      writeFileSync(`${out}live-timings.json`, JSON.stringify({ run: RUN, region: opts.region, summary: summary(), extras, failures, leftovers: { disks: disks.length, sandboxes: sbx.length } }, null, 2));
      console.log(`[archil live] run ${RUN}: ${events.length} operations; leftovers disks=${disks.length} sandboxes=${sbx.length}; timings in test-results/live-timings.json`);
      expect(disks).toEqual([]);
      expect(sbx).toEqual([]);
    });
  });
}
