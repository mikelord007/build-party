/**
 * Build Party — Archil cloud smoke probe.
 *
 *   npm run smoke                 # live run (needs ARCHIL_API_KEY + ARCHIL_REGION)
 *   npm run smoke -- --dry-run    # print the planned operation sequence, no network
 *
 * Every call below is a real `disk` 1.20.0 SDK method (types in
 * node_modules/disk/dist/archil-*.d.mts), a documented REST/S3 route, or a
 * documented Linux `archil` CLI command run inside a sandbox. Steps that no
 * documented interface can perform are reported as `unsupported`, never faked.
 * Findings: docs/probes/archil.md. Report: out/smoke-report.json.
 */
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Archil, VERSION, type Disk, type Sandbox, type SandboxMountSpec } from "disk";
import { ArchilRawS3 } from "./lib/archil-s3.ts";
import { createCheckpointViaSandboxCli } from "./lib/archil-cli.ts";
import { Recorder, Unsupported, registerSecret, sanitizeId, scrub, type StepStatus } from "./lib/report.ts";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT_PATH = join(HERE, "out", "smoke-report.json");
const AWS_REGIONS = ["aws-us-east-1", "aws-us-west-2", "aws-eu-west-1"]; // sandboxes + exec + checkpoints (docs: reference/regions)
const IMAGE = process.env.BP_SMOKE_IMAGE ?? "node:24-bookworm"; // documented default; SDK comment says ubuntu:26.04, so pin it
const MOUNT = "/mnt/world";
/** Repo-root .env (git-ignored). Only the ARCHIL_* names the SDK reads are imported; other secrets in it are ignored. */
const ENV_FILE = join(HERE, "..", "..", ".env");
const ENV_NAMES = ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_S3_BASE_URL", "ARCHIL_MAX_THROTTLE_WAIT"] as const;

function loadArchilEnv(): string | undefined {
  if (!existsSync(ENV_FILE)) return undefined;
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  const loaded: string[] = [];
  for (const name of ENV_NAMES) {
    const v = parsed[name];
    if (v && !process.env[name]) {
      process.env[name] = v;
      loaded.push(name);
    }
  }
  return loaded.length ? loaded.join(", ") : undefined;
}

// ---------------------------------------------------------------- the plan
const PLAN: { step: string; title: string; ops: string[] }[] = [
  {
    step: "1-provision",
    title: "Provision a small managed disk in an AWS region",
    ops: [
      "sdk  archil.disks.create({ name: 'bp-probe-<run>' })            POST /api/disks",
      "sdk  disk.removeTokenUser(<auto token id>)                       DELETE /api/disks/{id}/users/token  (least privilege)",
      "sdk  archil.disks.get(id) until status=available; read disk.capabilities ('checkpoints')",
    ],
  },
  {
    step: "2-attach",
    title: "Attach the trusted writer (this Node process, object API) and two read-only sandbox readers",
    ops: [
      "sdk  archil.sandboxes.create({ baseImage, mounts:[{disk, path:'/mnt/world', readOnly:true}], labels, onTimeout:'delete' }) x2   POST /api/sandboxes",
      "sdk  reader.exec('mount | grep /mnt/world; command -v archil')",
      "sdk  reader.exec('touch /mnt/world/x')  -> expect failure (EROFS) on a readOnly mount",
    ],
  },
  {
    step: "3-scene",
    title: "Write a scene JSON, flush, signal readiness, refresh readers, verify the same SHA-256 from both",
    ops: [
      "sdk  disk.putObject('worlds/smoke/scenes/main/scene.json', json)   S3 PutObject (committed on return)",
      "sdk  disk.headObject(key)                                          S3 HeadObject",
      "---  flush: object-API writes are already committed; recorded as noop-already-committed",
      "sdk  disk.putObject('worlds/smoke/scenes/main/READY', sha256)      readiness marker (orchestrator also signals in-process)",
      "sdk  reader.exec('archil invalidate-cache /mnt/world (if CLI present); sha256sum /mnt/world/<key>') x2, bounded retries",
    ],
  },
  {
    step: "4-worker-artifact",
    title: "Worker sandbox generates an artifact; trusted writer imports it content-addressed",
    ops: [
      "sdk  archil.sandboxes.create({ baseImage, labels })                no mounts (untrusted tool, no world access)",
      "sdk  worker.files.uploadFile(params.json, '/work/params.json')",
      "sdk  worker.run('node -e $BP_GEN_SCRIPT ...', { timeoutSeconds })  stream output, bounded at 64 KiB",
      "sdk  worker.files.downloadFile('/work/out/model.gltf', cb)",
      "sdk  disk.headObject / disk.putObject('assets/sha256/<aa>/<sha256>.gltf') ; disk.getObject -> re-hash",
    ],
  },
  {
    step: "5-checkpoint-branch",
    title: "Checkpoint, branch from it, modify the branch, prove the parent is unchanged",
    ops: [
      "sdk  worker.exec('command -v archil || curl -s https://archil.com/install | sh'); test -e /dev/fuse",
      "sdk  disk.addUser({ type:'token', ttl:'30m', oneUse:true })        purpose-scoped mount token (env only)",
      "cli  archil mount <org>/<disk> /mnt/bp-ckpt --region <r>          inside worker",
      "cli  archil sync /mnt/bp-ckpt ; archil checkpoints create /mnt/bp-ckpt ckpt-<run> ; archil unmount",
      "sdk  disk.removeTokenUser(token id)",
      "sdk  disk.createBranch({ name:'br-<run>', fromCheckpoint:'ckpt-<run>', idempotencyKey })   POST /api/disks/{id}/branches (retry 409 not-committed)",
      "sdk  disk.getBranch(name) ; disk.listBranches()",
      "rest GET  s3/<disk>.<branch>/<scene key>   (branch starts with parent content)",
      "rest PUT  s3/<disk>.<branch>/<scene key>   (modify branch)",
      "sdk  disk.getObject(<scene key>)          parent sha256 must be unchanged",
      "rest GET  s3/<disk>/<scene key>?versionId=ckpt-<run>   checkpoint content unchanged",
    ],
  },
  {
    step: "6-stop-restart",
    title: "Stop and restart the worker; verify its state survived; fork the stopped worker",
    ops: [
      "sdk  worker.exec('write /root/bp-state/state.json; sync')",
      "sdk  worker.stop()                                                 POST /api/sandboxes/{sid}/stop (root disk checkpointed)",
      "sdk  worker.fork({ name })                                         POST /api/sandboxes/{sid}/fork (no mounts -> allowed)",
      "sdk  fork.exec('cat state; sha256sum model')",
      "sdk  worker.start() ; archil.getSandbox(id) (reattach by id) ; exec('cat state; sha256sum model')",
    ],
  },
  {
    step: "6b-fork-mounted-guard",
    title: "Forking a running sandbox that has mounts is refused",
    ops: ["sdk  reader1.fork()  -> expect 409 sandbox_fork_mounted; record the reader's status afterwards"],
  },
  {
    step: "7-report",
    title: "Write out/smoke-report.json (sanitized ids, timings) and print a summary",
    ops: ["local write out/smoke-report.json"],
  },
  {
    step: "cleanup",
    title: "Cleanup in finally (also on Ctrl-C)",
    ops: [
      "sdk  fork/worker/readers: stop() then delete()   (delete requires stopped; forks before their source)",
      "sdk  disk.delete()                                DELETE /api/disks/{id}   (branches/checkpoints cannot be deleted individually)",
    ],
  },
];

function printPlan(): void {
  console.log("Archil smoke probe — planned operation sequence (dry run, no network calls)\n");
  for (const s of PLAN) {
    console.log(`[${s.step}] ${s.title}`);
    for (const op of s.ops) console.log(`    ${op}`);
    console.log("");
  }
  console.log(`Image: ${IMAGE}   Report: ${REPORT_PATH}`);
  console.log("Required env: ARCHIL_API_KEY, ARCHIL_REGION (one of " + AWS_REGIONS.join(", ") + ")");
}

function nodeAtLeast(major: number, minor: number): boolean {
  const [ma, mi] = process.versions.node.split(".").map(Number) as [number, number];
  return ma > major || (ma === major && mi >= minor);
}

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Small generator the worker runs: writes a one-triangle glTF scaled by params.size. */
const GEN_SCRIPT = `
const fs = require("fs");
const [paramsPath, outPath] = process.argv.slice(1);
const p = JSON.parse(fs.readFileSync(paramsPath, "utf8"));
const s = Number(p.size) || 1;
const pos = new Float32Array([0,0,0, s,0,0, 0,s,0]);
const buf = Buffer.from(pos.buffer);
const gltf = { asset: { version: "2.0", generator: "build-party-smoke" },
  buffers: [{ byteLength: buf.length, uri: "data:application/octet-stream;base64," + buf.toString("base64") }],
  bufferViews: [{ buffer: 0, byteLength: buf.length }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0,0,0], max: [s,s,0] }],
  meshes: [{ name: p.name, primitives: [{ attributes: { POSITION: 0 } }] }],
  nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0 };
fs.mkdirSync(require("path").dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(gltf));
console.log("generated", outPath, fs.statSync(outPath).size, "bytes");
`;

// ------------------------------------------------------------------- main
async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printPlan();
    return 0;
  }
  if (args.has("--dry-run")) {
    printPlan();
    return 0;
  }

  const loadedFromEnvFile = args.has("--no-env-file") ? undefined : loadArchilEnv();
  if (loadedFromEnvFile) console.log(`loaded ${loadedFromEnvFile} from repo-root .env (values not shown)`);
  const apiKey = process.env.ARCHIL_API_KEY;
  registerSecret(apiKey);
  const region = process.env.ARCHIL_REGION;
  const missing = [!apiKey && "ARCHIL_API_KEY", !region && "ARCHIL_REGION"].filter(Boolean);
  if (missing.length > 0 || !apiKey || !region) {
    console.error(
      [
        `archil smoke: missing required environment variable(s): ${missing.join(", ")}`,
        "",
        "  ARCHIL_API_KEY   Archil control-plane API key (key-...). Keys are scoped to ONE region.",
        `  ARCHIL_REGION    Region the key belongs to; must be an AWS region: ${AWS_REGIONS.join(" | ")}`,
        "  (optional) BP_SMOKE_IMAGE      sandbox image, default node:24-bookworm",
        "  (optional) ARCHIL_S3_BASE_URL  override the S3 endpoint (read by the SDK too)",
        "",
        "Nothing was called. To see what a live run would do without network access:",
        "  npm run smoke -- --dry-run",
      ].join("\n"),
    );
    return 2;
  }
  if (!AWS_REGIONS.includes(region)) {
    console.error(`archil smoke: ARCHIL_REGION=${region} is not an AWS region; sandboxes, exec and checkpoints need one of ${AWS_REGIONS.join(", ")}`);
    return 2;
  }
  if (!nodeAtLeast(22, 19)) {
    console.error(
      `archil smoke: Node ${process.versions.node} is too old. disk@${VERSION} requires >= 22.19 (its undici dependency calls ` +
        "zlib.createZstdDecompress at load time, which this Node lacks, so every network call fails). " +
        "`npm run smoke` uses the pinned node@22.24.0 in node_modules/.bin — run it through npm, or upgrade Node.",
    );
    return 3;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15).toLowerCase();
  const runId = `${stamp}-${randomBytes(2).toString("hex")}`;
  const labels = { "buildparty-smoke": runId };
  const rec = new Recorder(runId, {
    sdk: `disk@${VERSION}`,
    node: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    region,
    image: IMAGE,
  });
  const archil = new Archil({ apiKey, region, maxThrottleWait: 60 });
  const raw = new ArchilRawS3({ apiKey, region, baseUrl: process.env.ARCHIL_S3_BASE_URL });

  // State shared across steps and cleanup.
  let disk: Disk | undefined;
  const readers: Sandbox[] = [];
  let worker: Sandbox | undefined;
  let fork: Sandbox | undefined;
  const extras: Sandbox[] = [];
  const sceneKey = "worlds/smoke/scenes/main/scene.json";
  let sceneSha = "";
  let artifactSha = "";

  async function step(id: string, title: string, needs: boolean, fn: (facts: Record<string, unknown>) => Promise<void>): Promise<StepStatus> {
    const t0 = performance.now();
    const facts: Record<string, unknown> = {};
    if (!needs) {
      rec.stepResult({ step: id, title, status: "skipped", reason: "a prerequisite step did not succeed", ms: 0 });
      console.log(`[${id}] skipped (prerequisite failed)`);
      return "skipped";
    }
    console.log(`[${id}] ${title} ...`);
    let status: StepStatus = "ok";
    let reason: string | undefined;
    try {
      await fn(facts);
    } catch (e) {
      status = e instanceof Unsupported ? "unsupported" : "failed";
      reason = scrub(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    }
    const ms = Math.round(performance.now() - t0);
    rec.stepResult({ step: id, title, status, ms, ...(reason ? { reason } : {}), facts });
    console.log(`[${id}] ${status} in ${ms} ms${reason ? ` — ${reason.slice(0, 300)}` : ""}`);
    return status;
  }

  const createSandbox = (stepId: string, name: string, mounts?: SandboxMountSpec[]) =>
    rec.op(
      stepId,
      `create sandbox ${name.replace(runId, "<run>")}`,
      "sdk",
      "archil.sandboxes.create",
      () =>
        archil.sandboxes.create({
          name,
          baseImage: IMAGE,
          vcpuCount: 1,
          memSizeMiB: 2048,
          maxTtlSeconds: 3600,
          idleTtlSeconds: 900,
          onTimeout: "delete", // a crashed probe does not leave billable sandboxes behind
          labels,
          ...(mounts ? { mounts } : {}),
        }),
      (s) => ({ id: sanitizeId(s.id), status: s.status, image: s.baseImage, digest: s.imageDigest?.slice(0, 19), platform: s.platform, mounts: s.mounts.map((m) => ({ path: m.path, readOnly: m.readOnly, conditional: m.conditional })) }),
    );

  /**
   * sandbox.exec, with ONE visible retry when the process transport drops
   * (`connection_closed: Process connection closed before exit`, observed live
   * in run 2). Every command the probe runs through this helper is idempotent.
   * Both the failed attempt and the retry are recorded as separate operations.
   */
  const exec = async (stepId: string, sb: Sandbox, op: string, command: string, env?: Record<string, string>) => {
    const once = (label: string) =>
      rec.op(stepId, label, "sdk", "sandbox.exec", () => sb.exec(command, { env, timeoutSeconds: 300 }), (r) => ({
        status: r.status,
        exitCode: r.exitCode,
        stdoutTail: r.stdout.slice(-400),
        stderrTail: r.stderr.slice(-400),
      }));
    try {
      return await once(op);
    } catch (e) {
      if (!/connection_closed/.test(String((e as Error).message))) throw e;
      await sleep(1000);
      return once(`${op} (retry after connection_closed)`);
    }
  };

  // ------------------------------------------------------------- cleanup
  let cleaned = false;
  const leaked: string[] = [];
  async function cleanup(): Promise<void> {
    if (cleaned) return;
    cleaned = true;
    const t0 = performance.now();
    const destroy = async (sb: Sandbox | undefined, what: string) => {
      if (!sb) return;
      await rec.tryOp("cleanup", `refresh ${what}`, "sdk", "sandbox.refresh", () => sb.refresh());
      if (!["stopped", "exited", "failed", "deleted", "deleting"].includes(sb.status)) {
        await rec.tryOp("cleanup", `stop ${what}`, "sdk", "sandbox.stop", () => sb.stop());
      }
      const ok = await rec.tryOp("cleanup", `delete ${what}`, "sdk", "sandbox.delete", () => sb.delete().then(() => true));
      if (ok === undefined && sb.status !== "deleted") leaked.push(`sandbox ${what} ${sanitizeId(sb.id)}`);
    };
    for (const [i, x] of extras.entries()) await destroy(x, `extra${i + 1}`);
    await destroy(fork, "fork");
    await Promise.all([destroy(worker, "worker"), ...readers.map((r, i) => destroy(r, `reader${i + 1}`))]);
    if (disk) {
      const d = disk;
      let deleted = false;
      for (let attempt = 0; attempt < 5 && !deleted; attempt++) {
        deleted = (await rec.tryOp("cleanup", `delete disk (attempt ${attempt + 1})`, "sdk", "disk.delete", () => d.delete().then(() => true))) ?? false;
        if (!deleted) await sleep(3000 * (attempt + 1));
      }
      if (!deleted) leaked.push(`disk ${sanitizeId(d.id)}`);
    }
    rec.stepResult({
      step: "cleanup",
      title: "Delete sandboxes and disk",
      status: leaked.length ? "failed" : "ok",
      ms: Math.round(performance.now() - t0),
      facts: { order: "sandboxes (fork first) -> branches/checkpoints -> disk", branchesAndCheckpoints: "no delete API exists (docs: not currently supported); they can only go away with the disk" },
      ...(leaked.length ? { reason: `left behind: ${leaked.join(", ")} — find them with label buildparty-smoke=${runId}` } : {}),
    });
  }
  const onSignal = () => {
    console.error("\ninterrupted — cleaning up ...");
    void cleanup().finally(() => {
      rec.write(REPORT_PATH);
      process.exit(130);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // --------------------------------------------------------------- steps
  try {
    const s1 = await step("1-provision", PLAN[0]!.title, true, async (f) => {
      const created = await rec.op("1-provision", "create disk", "sdk", "archil.disks.create", () => archil.disks.create({ name: `bp-probe-${runId}` }), (r) => ({
        id: sanitizeId(r.disk.id),
        status: r.disk.status,
        region: r.disk.region,
        provider: r.disk.provider,
        returnedToken: r.token !== null,
      }));
      disk = created.disk;
      if (created.tokenIdentifier) {
        const tid = created.tokenIdentifier;
        await rec.op("1-provision", "revoke auto-generated mount token", "sdk", "disk.removeTokenUser", () => created.disk.removeTokenUser(tid));
      }
      for (let i = 0; i < 30; i++) {
        disk = await rec.op("1-provision", "get disk", "sdk", "archil.disks.get", () => archil.disks.get(created.disk.id), (d) => ({ status: d.status, capabilities: d.capabilities }));
        if (disk.status === "available") break;
        if (disk.status === "failed") throw new Error("disk entered status failed");
        await sleep(2000);
      }
      f.status = disk.status;
      f.capabilities = disk.capabilities ?? [];
      f.region = disk.region;
      if (disk.status !== "available") throw new Error(`disk not available after polling (status ${disk.status})`);
    });

    const s2 = await step("2-attach", PLAN[1]!.title, s1 === "ok", async (f) => {
      const d = disk!;
      f.writer = "trusted Node service via Disk.putObject/getObject (S3-compatible object API; no FUSE; works on Windows)";
      const made = await Promise.all(
        [1, 2].map((i) => createSandbox("2-attach", `bp-probe-${runId}-reader${i}`, [{ disk: d, path: MOUNT, readOnly: true }])),
      );
      readers.push(...made);
      const info: unknown[] = [];
      for (const [i, r] of readers.entries()) {
        const m = await exec("2-attach", r, `reader${i + 1} inspect mount`, `mount | grep ' ${MOUNT} ' || true; echo "archil=$(command -v archil || echo none)"; ls -la ${MOUNT} | head -5`);
        const w = await exec("2-attach", r, `reader${i + 1} write must fail`, `touch ${MOUNT}/should-not-exist 2>&1; echo rc=$?`);
        info.push({ reader: i + 1, mountLine: m.stdout.split("\n")[0], archilCli: /archil=(\S+)/.exec(m.stdout)?.[1], readOnlyWrite: w.stdout.trim().slice(-200) });
      }
      f.readers = info;
    });

    const s3 = await step("3-scene", PLAN[2]!.title, s2 === "ok", async (f) => {
      const d = disk!;
      const scene = JSON.stringify({ format: "buildparty.scene/1", runId, entities: [{ id: "spawn", type: "spawn-point", position: [0, 0, 0] }, { id: "crate-1", type: "prop", model: null, position: [1, 0, 2] }] }, null, 2);
      sceneSha = sha256(scene);
      await rec.op("3-scene", "write scene", "sdk", "disk.putObject", () => d.putObject(sceneKey, scene, { contentType: "application/json" }), (r) => ({ etag: r.etag }));
      const head = await rec.op("3-scene", "head scene", "sdk", "disk.headObject", () => d.headObject(sceneKey), (m) => m && { size: m.size, etag: m.etag });
      if (!head) throw new Error("scene not visible to HeadObject right after PutObject");
      f.flush = "noop-already-committed (object API writes are committed when PutObject returns; docs protocols/s3-api)";
      await rec.op("3-scene", "write READY marker", "sdk", "disk.putObject", () => d.putObject("worlds/smoke/scenes/main/READY", sceneSha, { contentType: "text/plain" }));
      const results: Record<string, unknown>[] = [];
      for (const [i, r] of readers.entries()) {
        let got = "";
        let attempts = 0;
        for (; attempts < 6 && got !== sceneSha; attempts++) {
          if (attempts > 0) await sleep(2000 * attempts);
          const res = await exec(
            "3-scene",
            r,
            `reader${i + 1} refresh + sha256 (attempt ${attempts + 1})`,
            `if command -v archil >/dev/null 2>&1; then archil invalidate-cache ${MOUNT} >/dev/null 2>&1 && echo invalidated=yes || echo invalidated=failed; else echo invalidated=no-cli; fi; sha256sum ${MOUNT}/${sceneKey} 2>&1 || true`,
          );
          got = /([0-9a-f]{64})/.exec(res.stdout)?.[1] ?? "";
          results[i] = { reader: i + 1, invalidate: /invalidated=(\S+)/.exec(res.stdout)?.[1], attempts: attempts + 1, sha256: got.slice(0, 12), match: got === sceneSha };
        }
      }
      f.expectedSha256 = sceneSha.slice(0, 12);
      f.readers = results;
      if (!results.every((r) => r.match)) throw new Error("readers did not converge on the writer's sha256");
    });

    const s4 = await step("4-worker-artifact", PLAN[3]!.title, s1 === "ok", async (f) => {
      const d = disk!;
      worker = await createSandbox("4-worker-artifact", `bp-probe-${runId}-worker`);
      const w = worker;
      const params = JSON.stringify({ name: "crate", size: 2 });
      await rec.op("4-worker-artifact", "upload params", "sdk", "sandbox.files.uploadFile", () => w.files.uploadFile(new TextEncoder().encode(params), "/work/params.json", { mode: 0o644 }));
      const proc = await rec.op("4-worker-artifact", "start generator (streamed)", "sdk", "sandbox.run", () =>
        w.run(`node -e "$BP_GEN_SCRIPT" /work/params.json /work/out/model.gltf`, { env: { BP_GEN_SCRIPT: GEN_SCRIPT }, timeoutSeconds: 120, collectOutput: false }),
        (p) => ({ processId: sanitizeId(p.id) }),
      );
      const LIMIT = 64 * 1024;
      let seen = 0;
      let out = "";
      for await (const chunk of proc.output) {
        seen += chunk.data.byteLength;
        if (seen > LIMIT) {
          await proc.kill();
          throw new Error("generator exceeded the 64 KiB output bound");
        }
        out += new TextDecoder().decode(chunk.data);
      }
      const result = await rec.op("4-worker-artifact", "wait generator", "sdk", "SandboxProcess.wait", () => proc.wait(), (r) => ({ status: r.status, exitCode: r.exitCode }));
      f.generatorOutput = out.trim().slice(0, 200);
      if (result.status !== "completed" || result.exitCode !== 0) throw new Error(`generator ended ${result.status} exit ${result.exitCode}`);
      const chunks: Uint8Array[] = [];
      await rec.op("4-worker-artifact", "download artifact", "sdk", "sandbox.files.downloadFile", () =>
        w.files.downloadFile("/work/out/model.gltf", (c) => {
          chunks.push(c);
        }),
      );
      const bytes = new Uint8Array(Buffer.concat(chunks));
      artifactSha = sha256(bytes);
      const key = `assets/sha256/${artifactSha.slice(0, 2)}/${artifactSha}.gltf`;
      const exists = await rec.op("4-worker-artifact", "head content-addressed key", "sdk", "disk.headObject", () => d.headObject(key), (m) => ({ exists: Boolean(m) }));
      if (!exists) await rec.op("4-worker-artifact", "import artifact", "sdk", "disk.putObject", () => d.putObject(key, bytes, { contentType: "model/gltf+json" }), (r) => ({ etag: r.etag }));
      const back = await rec.op("4-worker-artifact", "re-read imported artifact", "sdk", "disk.getObject", () => d.getObject(key), (b) => ({ bytes: b.byteLength }));
      f.artifact = { bytes: bytes.byteLength, sha256: artifactSha.slice(0, 12), key: key.replace(artifactSha, `${artifactSha.slice(0, 12)}…`) };
      if (sha256(back) !== artifactSha) throw new Error("imported artifact hash mismatch");
    });

    await step("5-checkpoint-branch", PLAN[4]!.title, s3 === "ok" && s4 === "ok", async (f) => {
      const d = disk!;
      if (!(d.capabilities ?? []).includes("checkpoints")) throw new Unsupported(`disk capabilities ${JSON.stringify(d.capabilities ?? [])} do not include "checkpoints"`);
      const name = `ckpt-${runId}`;
      const cli = await createCheckpointViaSandboxCli({ rec, step: "5-checkpoint-branch", sandbox: worker!, disk: d, region, checkpointName: name, runId });
      f.checkpoint = { name, cliVersion: cli.cliVersion, cliPreinstalled: cli.cliWasPreinstalled, devFuse: cli.devFuse };

      const branchName = `br-${runId}`;
      const idempotencyKey = crypto.randomUUID();
      let branch;
      for (let attempt = 0; ; attempt++) {
        try {
          branch = await rec.op("5-checkpoint-branch", `create branch (attempt ${attempt + 1})`, "sdk", "disk.createBranch", () =>
            d.createBranch({ name: branchName, fromCheckpoint: name, idempotencyKey }),
            (b) => ({ branch: b.branch_name, fromCheckpoint: b.from_checkpoint_name, fs: sanitizeId(b.filesystem_id) }),
          );
          break;
        } catch (e) {
          if ((e as { status?: number }).status === 409 && attempt < 8) {
            await sleep(1500 * (attempt + 1)); // "checkpoint is not yet committed"
            continue;
          }
          throw e;
        }
      }
      await rec.op("5-checkpoint-branch", "get branch", "sdk", "disk.getBranch", () => d.getBranch(branchName), (b) => ({ createdAt: b.created_at }));
      const all = await rec.op("5-checkpoint-branch", "list branches", "sdk", "disk.listBranches", () => d.listBranches(), (l) => ({ count: l.length }));
      f.branch = { name: branchName, listed: all.some((b) => b.branch_name === branchName) };

      const bucket = ArchilRawS3.bucket(d.id, branchName);
      const onBranch = await rec.op("5-checkpoint-branch", "read scene on branch", "rest", "GET s3 /{disk}.{branch}/{key}", () => raw.getObject(bucket, sceneKey), (b) => ({ bytes: b.byteLength }));
      const branchStartSha = sha256(onBranch);
      const modified = JSON.stringify({ format: "buildparty.scene/1", runId, branch: branchName, entities: [] });
      await rec.op("5-checkpoint-branch", "modify scene on branch", "rest", "PUT s3 /{disk}.{branch}/{key}", () => raw.putObject(bucket, sceneKey, modified, { contentType: "application/json" }));
      const branchAfter = sha256(await rec.op("5-checkpoint-branch", "re-read branch scene", "rest", "GET s3 /{disk}.{branch}/{key}", () => raw.getObject(bucket, sceneKey)));
      const parentAfter = sha256(await rec.op("5-checkpoint-branch", "re-read parent scene", "sdk", "disk.getObject", () => d.getObject(sceneKey)));
      const atCkpt = sha256(await rec.op("5-checkpoint-branch", "read scene at checkpoint", "rest", "GET s3 /{disk}/{key}?versionId={checkpoint}", () => raw.getObject(d.id, sceneKey, { versionId: name })));
      f.hashes = {
        parentOriginal: sceneSha.slice(0, 12),
        branchAtStart: branchStartSha.slice(0, 12),
        branchAfterEdit: branchAfter.slice(0, 12),
        parentAfterBranchEdit: parentAfter.slice(0, 12),
        atCheckpoint: atCkpt.slice(0, 12),
      };
      if (branchStartSha !== sceneSha) throw new Error("branch did not start from the checkpoint content");
      if (branchAfter !== sha256(modified)) throw new Error("branch edit not visible on branch");
      if (parentAfter !== sceneSha) throw new Error("PARENT CHANGED after branch edit");
      if (atCkpt !== sceneSha) throw new Error("checkpoint content changed");
    });

    await step("6-stop-restart", PLAN[5]!.title, s4 === "ok", async (f) => {
      const w = worker!;
      const nonce = randomBytes(8).toString("hex");
      await exec("6-stop-restart", w, "write worker state", `mkdir -p /root/bp-state && echo '{"nonce":"${nonce}"}' > /root/bp-state/state.json && sync`);
      await rec.op("6-stop-restart", "stop worker", "sdk", "sandbox.stop", () => w.stop(), (s) => ({ status: s.status, rootCheckpoint: s.checkpoint ? "present" : "absent" }));
      f.stoppedStatus = w.status;
      const check = `cat /root/bp-state/state.json; sha256sum /work/out/model.gltf`;
      try {
        fork = await rec.op("6-stop-restart", "fork stopped worker", "sdk", "sandbox.fork", () => w.fork({ name: `bp-probe-${runId}-fork` }), (s) => ({ id: sanitizeId(s.id), status: s.status }));
        const fr = await exec("6-stop-restart", fork, "fork reads state", check);
        f.fork = { stateSurvived: fr.stdout.includes(nonce), artifactSurvived: fr.stdout.includes(artifactSha) };
      } catch (e) {
        f.fork = { error: scrub(String((e as Error).message)).slice(0, 300) };
      }
      await rec.op("6-stop-restart", "start worker", "sdk", "sandbox.start", () => w.start(), (s) => ({ status: s.status }));
      const again = await rec.op("6-stop-restart", "reattach by id", "sdk", "archil.sandboxes.get(id)", () => archil.sandboxes.get(w.id), (s) => ({ status: s.status }));
      const r = await exec("6-stop-restart", again, "restarted worker reads state", check);
      f.restart = { stateSurvived: r.stdout.includes(nonce), artifactSurvived: r.stdout.includes(artifactSha) };
      if (!r.stdout.includes(nonce)) throw new Error("worker state did not survive stop/start");
      if (f.fork && (f.fork as { stateSurvived?: boolean }).stateSurvived === false) throw new Error("fork did not see the stopped worker's state");
    });

    // Guard check: the docs/types say a sandbox WITH mounts must be stopped before fork (409 sandbox_fork_mounted).
    await step("6b-fork-mounted-guard", "Forking a running sandbox that has mounts is refused", s2 === "ok", async (f) => {
      const r = readers[0]!;
      try {
        const unexpected = await rec.op("6b-fork-mounted-guard", "fork running reader (expect 409)", "sdk", "sandbox.fork", () => r.fork({ name: `bp-probe-${runId}-badfork` }));
        f.result = "fork unexpectedly succeeded";
        extras.push(unexpected); // make sure cleanup deletes it
        throw new Error("fork of a running sandbox with mounts was accepted, contradicting docs");
      } catch (e) {
        const err = e as { status?: number; code?: string; message?: string };
        if (f.result) throw e;
        f.refused = { status: err.status, code: err.code, message: scrub(String(err.message)).slice(0, 200) };
        if (err.status !== 409) throw new Error(`expected 409, got ${err.status ?? "no status"}: ${err.message}`);
      }
      await r.refresh();
      f.readerStatusAfter = r.status; // SDK pauses before the fork request; record where that leaves the source
    });

  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
    rec.stepResult({ step: "7-report", title: PLAN.find((p) => p.step === "7-report")!.title, status: "ok", ms: 0 });
    rec.write(REPORT_PATH);
  }

  // ------------------------------------------------------------- summary
  console.log("\n=== Archil smoke summary ===");
  for (const s of rec.steps) console.log(`${s.status.padEnd(11)} ${String(s.ms).padStart(7)} ms  ${s.step}${s.reason ? `  — ${s.reason.slice(0, 160)}` : ""}`);
  const failedOps = rec.ops.filter((o) => !o.ok).length;
  console.log(`${rec.ops.length} provider operations recorded (${failedOps} failed). Report: ${REPORT_PATH}`);
  const anyFailed = rec.steps.some((s) => s.status === "failed");
  return anyFailed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("archil smoke: fatal:", scrub(err instanceof Error ? err.stack ?? err.message : String(err)));
    process.exit(1);
  },
);
