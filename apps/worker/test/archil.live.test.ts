/**
 * LIVE Archil run of the worker bundle. Skipped unless ARCHIL_WORKER_LIVE=1. Reads ONLY the ARCHIL_*
 * names from the repo-root .env (never printed). Resources are tiny, named `bp-test-*-<run>`, removed in
 * afterAll, and the account is checked for leftovers of this run.
 *
 *   ARCHIL_WORKER_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/worker run test:live
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  ArchilSandboxProvider,
  ArchilStorageProvider,
  WorldDisk,
  archilOptionsFromEnv,
  createOperationLog,
  importJobOutputs,
  recordOperations,
  type OperationEvent,
} from "@buildparty/archil";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkerClient } from "../src/client/worker-client.js";
import type { ProgressLine } from "../src/runtime/job.js";
import { sha } from "./helpers.js";
import { seedTinyWorld, type TinyWorld } from "./world-fixture.js";

const PKG = resolve(import.meta.dirname, "..");
const ENV_FILE = resolve(PKG, "..", "..", ".env");
if (process.env.ARCHIL_WORKER_LIVE === "1" && existsSync(ENV_FILE)) {
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const k of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT"]) {
    if (process.env[k] === undefined && parsed[k] !== undefined) process.env[k] = parsed[k];
  }
}
const live = process.env.ARCHIL_WORKER_LIVE === "1" && Boolean(process.env.ARCHIL_API_KEY) && Boolean(process.env.ARCHIL_REGION);

if (!live) {
  describe("worker on Archil (live)", () => {
    it.skip("skipped: set ARCHIL_WORKER_LIVE=1 (keys come from the repo-root .env)", () => undefined);
  });
} else {
  const RUN = randomBytes(3).toString("hex");
  const PREFIX = "bp-test-";
  const LABELS = { "bp-test": RUN };
  const BUNDLE = join(PKG, "dist", "worker.bundle.mjs");
  const log = createOperationLog();
  const events: OperationEvent[] = recordOperations(log, 100_000).events;
  const timings: Record<string, unknown> = {};
  const lap = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await f();
    } finally {
      timings[name] = Math.round(performance.now() - t0);
    }
  };

  describe("worker on Archil (live)", () => {
    const opts = archilOptionsFromEnv();
    let storage: ArchilStorageProvider;
    let sandboxes: ArchilSandboxProvider;
    let diskId: string | undefined;
    let sandboxId: string | undefined;
    let world: TinyWorld;
    let meta: { bytes: number; sha256: string };
    let leftovers: { disks: number; sandboxes: number } | null = null;

    beforeAll(async () => {
      execFileSync(process.execPath, [join(PKG, "scripts", "bundle.mjs")], { cwd: PKG, stdio: "pipe", windowsHide: true });
      meta = JSON.parse(readFileSync(join(PKG, "dist", "worker.bundle.json"), "utf8"));
      storage = new ArchilStorageProvider({ ...opts, log, checkpointer: false });
      sandboxes = new ArchilSandboxProvider({ client: storage.client, log, secretValues: [opts.apiKey] });
    }, 120_000);

    afterAll(async () => {
      try {
        if (sandboxId) await sandboxes.destroy(sandboxId).catch(() => undefined);
        await storage.dispose().catch(() => undefined);
        if (diskId) await storage.deleteDisk(diskId).catch(() => undefined);
        // Hygiene: only this run's resources (other agents may legitimately hold bp-test-* resources).
        const check = new ArchilStorageProvider({ ...opts, checkpointer: false });
        const sbxCheck = new ArchilSandboxProvider({ client: check.client });
        const mine = (n: string | undefined) => Boolean(n?.includes(RUN));
        let disks = (await check.listDisks(PREFIX)).filter((d) => mine(d.name));
        let sbx = (await sbxCheck.listByNamePrefix(PREFIX)).filter((s) => mine(s.name) && s.status !== "deleted" && s.status !== "deleting");
        for (let i = 0; i < 10 && (disks.length || sbx.length); i++) {
          for (const s of sbx) await sbxCheck.destroy(s.id).catch(() => undefined);
          for (const d of disks) await check.deleteDisk(d.diskId).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 3000));
          disks = (await check.listDisks(PREFIX)).filter((d) => mine(d.name));
          sbx = (await sbxCheck.listByNamePrefix(PREFIX)).filter((s) => mine(s.name) && s.status !== "deleted" && s.status !== "deleting");
        }
        await check.dispose().catch(() => undefined);
        leftovers = { disks: disks.length, sandboxes: sbx.length };
      } finally {
        const by = new Map<string, number[]>();
        for (const e of events) if (e.ok) by.set(e.op, [...(by.get(e.op) ?? []), e.ms]);
        const ops = [...by.entries()].map(([op, ms]) => ({ op, n: ms.length, minMs: Math.min(...ms), maxMs: Math.max(...ms), totalMs: ms.reduce((a, b) => a + b, 0) })).sort((a, b) => a.op.localeCompare(b.op));
        const failures = events.filter((e) => !e.ok).map((e) => ({ op: e.op, error: e.error, ms: e.ms }));
        mkdirSync(join(PKG, "test-results"), { recursive: true });
        writeFileSync(
          join(PKG, "test-results", "live-timings.json"),
          `${JSON.stringify({ note: "LIVE Archil run (real sandbox + disk); timings in ms", run: RUN, region: opts.region, image: "node:24-bookworm (provider default)", bundle: meta, timings, operations: ops, failures, leftovers }, null, 2)}\n`,
        );
      }
      expect(leftovers).toEqual({ disks: 0, sandboxes: 0 });
    }, 600_000);

    it("runs generateStructure castle against a read-only mounted world, imports outputs, resumes after stop/start", { timeout: 900_000 }, async () => {
      diskId = (await lap("createDisk", () => storage.createDisk(`${PREFIX}wworld-${RUN}`))).diskId;
      const disk = new WorldDisk(storage, { diskId });
      world = await lap("seedTinyWorld", () => seedTinyWorld(disk, null, diskId!, "/mnt/world"));
      const info = await lap("createSandbox", () =>
        sandboxes.create({ name: `${PREFIX}wsbx-${RUN}`, mounts: [{ diskId: diskId!, path: "/mnt/world", readOnly: true }], timeoutMs: 1_200_000, onTimeout: "delete", labels: LABELS, vcpu: 1, memoryMiB: 1024 }),
      );
      sandboxId = info.id;
      const nodeV = await sandboxes.exec(sandboxId, ["node", "--version"], { timeoutMs: 30_000, maxOutputBytes: 1000, idempotent: true });
      timings["guestNode"] = nodeV.stdout.trim();
      const bundle = new Uint8Array(readFileSync(BUNDLE));
      await lap("uploadBundle", () => sandboxes.upload(sandboxId!, "/work/bin/worker.bundle.mjs", bundle, { maxBytes: 64 * 1024 * 1024 }));

      const client = new WorkerClient({ sandboxProvider: sandboxes, sandboxId, timeoutMs: 600_000 });
      const worldRef = { mount: "/mnt/world", revisionId: world.revisionId, manifestHash: world.manifestHash };
      const args = { recipe: { kind: "castle" as const, seed: 21 }, placement: { position: [-20, 15] as [number, number], faceToward: [0, 0] as [number, number] } };
      const progress: { line: ProgressLine; atMs: number }[] = [];
      const t0 = performance.now();
      const r = await lap("runCastle", () => client.runTool({ jobId: "job_live_castle", tool: "generateStructure", args, seed: 21, worldRef, onProgress: (line) => progress.push({ line, atMs: Math.round(performance.now() - t0) }) }));
      expect(r.stderrTail).toBe("");
      expect(r.exitCode).toBe(0);
      expect(r.result!.placement!.terrainSource).toBe("mount");
      expect(r.output!.worker.runnerSha256).toBe(meta.sha256);
      expect(progress.length).toBeGreaterThan(2);
      expect(progress.at(-1)!.line).toMatchObject({ t: "result", status: "ok" });
      timings["castleProgressLines"] = progress.length;
      timings["castleFirstProgressMs"] = progress[0]!.atMs;
      timings["castleWorkerSteps"] = r.output!.timings;

      const imp = await lap("importJobOutputs", () => importJobOutputs(r.source, r.manifest, disk));
      expect(imp.files.length).toBe(r.manifest!.files.length);
      await lap("verifyHashes", async () => {
        for (const f of r.manifest!.files) expect(sha(await disk.getBlob(f.sha256))).toBe(f.sha256);
      });
      timings["castleFiles"] = r.manifest!.files.length;
      timings["castleBytes"] = r.manifest!.files.reduce((a, f) => a + f.bytes, 0);

      // Half-finished job: crash after the "model" step, stop + start the sandbox, resume from state.json.
      const crash = await lap("runCrash", () => client.runTool({ jobId: "job_live_resume", tool: "generateStructure", args, seed: 21, worldRef, env: { BP_WORKER_FAULT_AFTER_STEP: "model" } }));
      expect(crash.exitCode).toBe(70);
      expect(crash.output).toBeNull();
      await lap("stopSandbox", () => sandboxes.stop(sandboxId!));
      await lap("startSandbox", () => sandboxes.start(sandboxId!));
      const st = await sandboxes.exec(sandboxId, ["cat", "/work/jobs/job_live_resume/state.json"], { timeoutMs: 30_000, maxOutputBytes: 100_000, idempotent: true });
      expect(st.exitCode).toBe(0);
      const resumed = await lap("runResume", () => client.runTool({ jobId: "job_live_resume", tool: "generateStructure", args, seed: 21, worldRef, reuseInput: true }));
      expect(resumed.exitCode).toBe(0);
      expect(resumed.output!.resumedSteps).toEqual(["placement", "model"]);
      // Resumed output is byte-identical to the uninterrupted run.
      expect(resumed.output!.files).toEqual(r.output!.files);
      timings["resumeWorkerSteps"] = resumed.output!.timings;
    });
  });
}
