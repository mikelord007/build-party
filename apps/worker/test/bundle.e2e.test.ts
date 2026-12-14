/**
 * End to end through the release bundle: `node dist/worker.bundle.mjs` as a child process via
 * LocalSandboxProvider + WorkerClient, then importJobOutputs into a local WorldDisk.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalSandboxProvider, importJobOutputs } from "@buildparty/archil";
import { beforeAll, describe, expect, it } from "vitest";
import { WorkerClient, runTool } from "../src/client/worker-client.js";
import type { ProgressLine } from "../src/runtime/job.js";
import { islandTerrain, makeJob, run, sha, tempRoot } from "./helpers.js";
import { makeTinyWorld } from "./world-fixture.js";

const PKG = resolve(import.meta.dirname, "..");
const BUNDLE = join(PKG, "dist", "worker.bundle.mjs");
let meta: { bytes: number; sha256: string };

beforeAll(() => {
  execFileSync(process.execPath, [join(PKG, "scripts", "bundle.mjs")], { cwd: PKG, stdio: "pipe", windowsHide: true });
  meta = JSON.parse(readFileSync(join(PKG, "dist", "worker.bundle.json"), "utf8"));
}, 120_000);

describe("bundle end to end", () => {
  it("runs generateStructure in a local sandbox and imports the outputs into a WorldDisk", async () => {
    expect(existsSync(BUNDLE)).toBe(true);
    const w = await makeTinyWorld("bp-test-e2e");
    const provider = new LocalSandboxProvider({ scratchRoot: tempRoot("sbx"), runners: { worker: BUNDLE } });
    const sbx = await provider.create({ image: "worker", timeoutMs: 300_000 });
    const client = new WorkerClient({ sandboxProvider: provider, sandboxId: sbx.id });
    const progress: ProgressLine[] = [];
    const t0 = performance.now();
    const r = await client.runTool({
      jobId: "job_e2e_castle",
      tool: "generateStructure",
      args: { recipe: { kind: "castle", seed: 21 }, placement: { position: [-20, 15], faceToward: [0, 0] } },
      seed: 21,
      worldRef: { mount: w.mount, revisionId: w.revisionId, manifestHash: w.manifestHash },
      onProgress: (l) => progress.push(l),
      timeoutMs: 120_000,
    });
    const ms = performance.now() - t0;
    expect(r.stderrTail).toBe("");
    expect(r.exitCode).toBe(0);
    expect(r.result!.placement!.terrainSource).toBe("mount");
    expect(r.output!.worker.runnerSha256).toBe(meta.sha256);
    expect(progress.some((p) => p.t === "progress")).toBe(true);
    expect(progress.at(-1)).toMatchObject({ t: "result", status: "ok" });
    const imp = await importJobOutputs(r.source, r.manifest, w.disk);
    expect(imp.files.length).toBe(r.manifest!.files.length);
    for (const f of r.manifest!.files) {
      const blob = await w.disk.getBlob(f.sha256);
      expect(sha(blob)).toBe(f.sha256);
    }
    // same bytes as the in-process runner (determinism across runner builds)
    const local = await run(await makeJob({ jobId: "job_e2e_castle", tool: "generateStructure", seed: 21, args: { recipe: { kind: "castle", seed: 21 }, placement: { position: [-20, 15], faceToward: [0, 0] } }, worldRef: { mount: w.mount, revisionId: w.revisionId, manifestHash: w.manifestHash } }));
    expect(local.output!.files).toEqual(r.output!.files);
    writeFileSync(join(PKG, "test-results", "local-timings.json"), `${JSON.stringify({ note: "local LocalSandboxProvider run of the bundle (not Archil)", bundle: meta, generateStructureCastleMs: Math.round(ms), steps: r.output!.timings }, null, 2)}\n`);
    await provider.destroy(sbx.id);
  });

  it("maps exit codes, cancels via AbortSignal and resumes after a crash (local job root)", async () => {
    const root = tempRoot("jobs");
    const heavy = { prototypes: [{ recipe: { kind: "plant", params: { variant: "pine" } } }], area: { kind: "circle" as const, centre: [0, 0] as [number, number], radius: 100 }, count: 6000, minSpacing: 1.2, terrain: { descriptor: islandTerrain() }, preview: { size: 512 } };
    const bad = await runTool({ localJobRoot: root, bundlePath: BUNDLE, jobId: "job_bad", tool: "generateStructure", args: { recipe: { kind: "castle" }, nope: true } as never, seed: 1 });
    expect(bad.exitCode).toBe(2);
    expect(bad.error!.code).toBe("invalidInput");

    const ac = new AbortController();
    const cancelled = await runTool({
      localJobRoot: root,
      bundlePath: BUNDLE,
      jobId: "job_cancel",
      tool: "scatterInstances",
      args: heavy,
      seed: 2,
      limits: { protocol: { maxInstancesPerBatch: 20000 } },
      signal: ac.signal,
      cancelGraceMs: 20_000,
      onProgress: (l) => {
        if (l.t === "step" && l.status === "done") ac.abort();
      },
    });
    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.exitCode).toBe(5);
    expect(cancelled.output!.status).toBe("cancelled");

    const crash = await runTool({ localJobRoot: root, bundlePath: BUNDLE, jobId: "job_crash", tool: "generateStructure", args: { recipe: { kind: "tower", seed: 3 } }, seed: 3, env: { BP_WORKER_FAULT_AFTER_STEP: "model" } });
    expect(crash.exitCode).toBe(70);
    expect(crash.output).toBeNull();
    const resumed = await runTool({ localJobRoot: root, bundlePath: BUNDLE, jobId: "job_crash", tool: "generateStructure", args: { recipe: { kind: "tower", seed: 3 } }, seed: 3, reuseInput: true });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.output!.resumedSteps).toEqual(["placement", "model"]);
  });

  it.skipIf(process.platform === "win32")("exits 5 on SIGTERM", async () => {
    const dir = await makeJob({ tool: "scatterInstances", args: { prototypes: [{ recipe: { kind: "plant" } }], area: { kind: "circle", centre: [0, 0], radius: 100 }, count: 6000, minSpacing: 1.2, terrain: { descriptor: islandTerrain() }, preview: { size: 512 } }, limits: { protocol: { maxInstancesPerBatch: 20000 } } });
    const child = spawn(process.execPath, [BUNDLE, "run", "--job", dir], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.on("data", (b: Buffer) => {
      if (b.toString().includes('"status":"done"')) child.kill("SIGTERM");
    });
    const code = await new Promise<number | null>((r) => child.once("close", r));
    expect(code).toBe(5);
    const out = JSON.parse(readFileSync(join(dir, "job-output.json"), "utf8"));
    expect(out.status).toBe("cancelled");
  });
});
