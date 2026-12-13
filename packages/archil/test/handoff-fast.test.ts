/**
 * Fast import path: one probe exec (real `node -e PROBE_SCRIPT` run locally through an argv-only
 * test sandbox whose guest `/work` maps to a host directory), packed transfer, bounded concurrency,
 * stat fallback, the superset job-output manifest, and NotFound on missing downloads.
 */
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandboxProvider,
  LocalStorageProvider,
  NotFoundError,
  WorldDisk,
  classifyDownloadError,
  contentHash,
  createOperationLog,
  importJobOutputs,
  parseJobOutputManifest,
  type ExecOptions,
  type ExecResult,
  type SandboxProvider,
  type TransferOptions,
} from "../src/index.js";
import { archilErrorMapper } from "../src/archil/errors.js";
import { glb, png } from "./fixtures/world.js";

let base: string;
let storage: LocalStorageProvider;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "bp-archil-fast-"));
  storage = new LocalStorageProvider({ root: join(base, "disks") });
});
afterAll(() => rm(base, { recursive: true, force: true }));

async function freshDisk(name: string): Promise<WorldDisk> {
  return new WorldDisk(storage, { diskId: (await storage.createDisk(name)).diskId });
}

/**
 * Minimal "arbitrary argv" sandbox for tests: `node` runs the host Node, `stat -c %F|%s` is
 * emulated, guest paths under /work map into `root`. Counts calls and in-flight downloads.
 */
class ArgvTestSandbox {
  readonly provider = "local" as const;
  readonly log = createOperationLog();
  readonly capabilities = { provider: "local" as const, mounts: false, pause: false, stopStart: false, fork: false, reattach: false, arbitraryCommands: true, shellStringTransport: false };
  execs: string[][] = [];
  downloads = 0;
  inFlight = 0;
  maxInFlight = 0;
  constructor(readonly root: string) {}
  host(p: string): string {
    return p.startsWith("/work/") ? join(this.root, ...p.slice("/work/".length).split("/")) : p;
  }
  async exec(_id: string, argv: readonly string[], o: ExecOptions): Promise<ExecResult> {
    this.execs.push([...argv]);
    if (argv[0] === "stat") {
      const lines: string[] = [];
      for (const p of argv.slice(4)) {
        const st = await lstat(this.host(p)).catch(() => null);
        if (!st) return { status: "exited", exitCode: 1, stdout: lines.join("\n"), stderr: "missing", truncated: false, ms: 0 };
        lines.push(`${st.isSymbolicLink() ? "symbolic link" : st.isFile() ? "regular file" : "directory"}|${st.size}`);
      }
      return { status: "exited", exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "", truncated: false, ms: 0 };
    }
    if (argv[0] !== "node") return { status: "exited", exitCode: 127, stdout: "", stderr: `${argv[0]}: not found`, truncated: false, ms: 0 };
    const args = argv.slice(1).map((a) => (a.startsWith("/work/") ? this.host(a) : a));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, args, { shell: false, windowsHide: true });
      let stdout = "";
      let stderr = "";
      let total = 0;
      let limited = false;
      child.stdout.on("data", (b: Buffer) => {
        total += b.byteLength;
        if (total > o.maxOutputBytes) {
          limited = true;
          child.kill();
        } else stdout += b.toString("utf8");
      });
      child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
      child.on("close", (code) => resolve(limited ? { status: "output-limit", stdout, stderr, truncated: true, ms: 0 } : { status: "exited", exitCode: code ?? 1, stdout, stderr, truncated: false, ms: 0 }));
    });
  }
  async download(_id: string, p: string, o: TransferOptions): Promise<Uint8Array> {
    this.downloads++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((r) => setTimeout(r, 15));
      const bytes = new Uint8Array(await readFile(this.host(p)).catch((e) => {
        throw new NotFoundError(String(e));
      }));
      if (bytes.byteLength > o.maxBytes) throw new Error("too big");
      return bytes;
    } finally {
      this.inFlight--;
    }
  }
}

const enc = (s: string) => new TextEncoder().encode(s);
const entry = (path: string, bytes: Uint8Array, kind: string, extra: Record<string, unknown> = {}) => ({ path, sha256: contentHash(bytes), bytes: bytes.byteLength, kind, ...extra });

async function setupJob(sbxRoot: string, jobId: string, files: Record<string, Uint8Array>): Promise<void> {
  for (const [rel, data] of Object.entries(files)) {
    const p = join(sbxRoot, "jobs", jobId, ...rel.split("/"));
    await mkdir(join(p, ".."), { recursive: true });
    await writeFile(p, data);
  }
}

function sevenFiles(tag: string): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (let i = 0; i < 4; i++) out[`out/lod${i}.glb`] = glb(`${tag}-lod${i}-${"x".repeat(1000 * (i + 1))}`);
  out["out/preview.png"] = png(`${tag}-preview`);
  out["out/recipe.json"] = enc(JSON.stringify({ tag }));
  out["out/entities.json"] = enc(JSON.stringify({ entities: [tag] }));
  return out;
}

function manifestFor(jobId: string, files: Record<string, Uint8Array>, extra: Record<string, unknown> = {}) {
  const kind = (p: string) => (p.endsWith(".glb") ? "model" : p.endsWith(".png") ? "preview" : p.includes("recipe") ? "recipe" : "object");
  return { schemaVersion: 1, kind: "job-output", jobId, files: Object.entries(files).map(([p, b]) => entry(p, b, kind(p))), ...extra };
}

describe("importJobOutputs: probe + packed transfer", () => {
  it("imports 7 files with ONE exec and zero downloads; the retry skips everything but re-verifies hashes in the sandbox", async () => {
    const root = join(base, "sbx-a");
    const files = sevenFiles("a");
    await setupJob(root, "job_fast", files);
    const sbx = new ArgvTestSandbox(root);
    const disk = await freshDisk("bp-test-fast-a");
    const source = { kind: "sandbox" as const, provider: sbx as unknown as SandboxProvider, sandboxId: "t" };
    const m = manifestFor("job_fast", files);
    const r1 = await importJobOutputs(source, m, disk);
    expect(r1.files.map((f) => f.status)).toEqual(Array(7).fill("imported"));
    expect(r1.stats).toMatchObject({ probe: "node", packedFiles: 7, downloadedFiles: 0, skippedFiles: 0 });
    expect(sbx.execs.length).toBe(1);
    expect(sbx.downloads).toBe(0);
    for (const f of m.files) expect(contentHash(await disk.getBlob(f.sha256))).toBe(f.sha256);

    const r2 = await importJobOutputs(source, m, disk);
    expect(r2.files.every((f) => f.status === "already-present")).toBe(true);
    expect(r2.stats).toMatchObject({ probe: "node", packedFiles: 0, downloadedFiles: 0, skippedFiles: 7 });
    expect(r2.importedBytes).toBe(0);

    // Tamper with an output whose blob IS stored: the sandbox-side hash no longer matches -> refused.
    await writeFile(join(root, "jobs", "job_fast", "out", "recipe.json"), JSON.stringify({ tag: "b" }));
    await expect(importJobOutputs(source, m, disk)).rejects.toMatchObject({ code: "Integrity" });
  });

  it("downloads what does not fit the pack budget, with bounded concurrency", async () => {
    const root = join(base, "sbx-b");
    const files = sevenFiles("b");
    await setupJob(root, "job_b", files);
    const sbx = new ArgvTestSandbox(root);
    const disk = await freshDisk("bp-test-fast-b");
    const source = { kind: "sandbox" as const, provider: sbx as unknown as SandboxProvider, sandboxId: "t" };
    const r = await importJobOutputs(source, manifestFor("job_b", files), disk, { packMaxBytes: 3000, concurrency: 2 });
    expect(r.stats!.packedFiles).toBeGreaterThan(0);
    expect(r.stats!.downloadedFiles).toBe(7 - r.stats!.packedFiles);
    expect(sbx.maxInFlight).toBeLessThanOrEqual(2);

    const disk2 = await freshDisk("bp-test-fast-b2");
    const sbx2 = new ArgvTestSandbox(root);
    const r2 = await importJobOutputs({ ...source, provider: sbx2 as unknown as SandboxProvider }, manifestFor("job_b", files), disk2, { transfer: "per-file", concurrency: 3 });
    expect(r2.stats).toMatchObject({ probe: "node", packedFiles: 0, downloadedFiles: 7 });
    expect(sbx2.maxInFlight).toBeGreaterThan(1);
    expect(sbx2.maxInFlight).toBeLessThanOrEqual(3);
  });

  it("refuses symlinks, parent-directory escapes, missing outputs and size lies before storing anything", async (ctx) => {
    const root = join(base, "sbx-c");
    const good = glb("good");
    await setupJob(root, "job_c", { "out/good.glb": good });
    const outside = join(base, "outside-c");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "x.glb"), glb("x"));
    const sbx = new ArgvTestSandbox(root);
    const disk = await freshDisk("bp-test-fast-c");
    const source = { kind: "sandbox" as const, provider: sbx as unknown as SandboxProvider, sandboxId: "t" };
    const mk = (files: unknown[]) => ({ schemaVersion: 1, kind: "job-output", jobId: "job_c", files });
    await expect(importJobOutputs(source, mk([entry("out/good.glb", good, "model"), entry("out/none.glb", glb("none"), "model")]), disk)).rejects.toMatchObject({ code: "Invalid" });
    await expect(importJobOutputs(source, mk([{ ...entry("out/good.glb", good, "model"), bytes: good.byteLength - 1 }]), disk)).rejects.toMatchObject({ code: "Integrity" });
    expect(await disk.hasBlob(contentHash(good))).toBe(false);
    try {
      await symlink(outside, join(root, "jobs", "job_c", "linkdir"), "junction");
    } catch {
      return ctx.skip();
    }
    await expect(importJobOutputs(source, mk([entry("out/good.glb", good, "model"), entry("linkdir/x.glb", glb("x"), "model")]), disk)).rejects.toMatchObject({ code: "Forbidden" });
    await expect(importJobOutputs(source, mk([entry("linkdir", glb("x"), "model")]), disk)).rejects.toMatchObject({ code: "Forbidden" });
    expect(await disk.hasBlob(contentHash(good))).toBe(false);
    let fileLink = true;
    await symlink(join(outside, "x.glb"), join(root, "jobs", "job_c", "out", "l.glb"), "file").catch(() => (fileLink = false));
    if (fileLink) await expect(importJobOutputs(source, mk([entry("out/l.glb", glb("x"), "model")]), disk)).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("falls back to stat + downloads when the guest has no node", async () => {
    const root = join(base, "sbx-d");
    const files = sevenFiles("d");
    await setupJob(root, "job_d", files);
    const sbx = new ArgvTestSandbox(root);
    const disk = await freshDisk("bp-test-fast-d");
    const source = { kind: "sandbox" as const, provider: sbx as unknown as SandboxProvider, sandboxId: "t" };
    const r = await importJobOutputs(source, manifestFor("job_d", files), disk, { probeNode: "no-such-node" });
    expect(r.stats).toMatchObject({ probe: "stat", packedFiles: 0, downloadedFiles: 7 });
    expect(sbx.execs.map((a) => a[0])).toEqual(["no-such-node", "stat"]);
    const r2 = await importJobOutputs(source, manifestFor("job_d", files), await freshDisk("bp-test-fast-d2"), { probeNode: false });
    expect(r2.stats!.probe).toBe("stat");
  });
});

describe("job-output manifest superset", () => {
  const model = glb("superset");
  const workerOutput = {
    schemaVersion: 1,
    kind: "job-output",
    jobId: "job_super",
    files: [entry("out/m.glb", model, "model", { mime: "model/gltf-binary", dependsOn: [] })],
    status: "ok",
    exitCode: 0,
    tool: "generateStructure",
    toolVersion: 1,
    result: { anything: [1, 2, 3] },
    worker: { version: "0.1.0", runnerSha256: null, node: "v24.0.0", platform: "linux", blender: null },
    inputSha256: null,
    resumedSteps: [],
    timings: { totalMs: 5, steps: [{ key: "model", ms: 5, resumed: false }] },
  };

  it("accepts the worker's job-output.json as-is and preserves its extra fields", async () => {
    const m = parseJobOutputManifest(workerOutput);
    expect(m.result).toEqual({ anything: [1, 2, 3] });
    expect(m.worker?.version).toBe("0.1.0");
    expect(m.timings?.totalMs).toBe(5);
    expect(m.status).toBe("ok");
    const dir = join(base, "jobs-super");
    await mkdir(join(dir, "out"), { recursive: true });
    await writeFile(join(dir, "out", "m.glb"), model);
    const r = await importJobOutputs({ kind: "dir", jobDir: dir }, workerOutput, await freshDisk("bp-test-super"));
    expect(r.files[0]!.status).toBe("imported");
  });

  it("still validates what matters: files strictly, typed extras, unknown keys, and refuses non-ok jobs", async () => {
    expect(() => parseJobOutputManifest({ ...workerOutput, status: "weird" })).toThrow(/invalid/);
    expect(() => parseJobOutputManifest({ ...workerOutput, surprise: 1 })).toThrow(/invalid/);
    expect(() => parseJobOutputManifest({ ...workerOutput, files: [{ ...workerOutput.files[0]!, extra: 1 }] })).toThrow(/invalid/);
    expect(() => parseJobOutputManifest({ ...workerOutput, files: [{ ...workerOutput.files[0]!, path: "../x" }] })).toThrow(/invalid/);
    await expect(importJobOutputs({ kind: "dir", jobDir: base }, { ...workerOutput, status: "failed" }, await freshDisk("bp-test-super2"))).rejects.toMatchObject({ code: "Invalid" });
  });
});

describe("download of a missing file is NotFound", () => {
  it("local sandbox", async () => {
    const sbx = new LocalSandboxProvider({ scratchRoot: join(base, "sbx-nf"), runners: { r: fileURLToPath(new URL("./fixtures/runner.mjs", import.meta.url)) } });
    const id = (await sbx.create({ image: "r" })).id;
    try {
      await expect(sbx.download(id, "/work/jobs/nope/job-output.json", { maxBytes: 100 })).rejects.toMatchObject({ code: "NotFound" });
    } finally {
      await sbx.destroy(id);
    }
  });

  it("Archil: the SDK's transfer error with cat's diagnostic maps to NotFound/Invalid/Forbidden; transport failures stay Transient", () => {
    const mapper = archilErrorMapper();
    const sdkError = (cause: string) => Object.assign(new Error(`Sandbox file download failed for /p: ${cause}`), { name: "SandboxFileTransferError", status: 500, code: "SANDBOX_FILE_TRANSFER_FAILED", cause: new Error(cause) });
    expect(classifyDownloadError(sdkError("cat: /p: No such file or directory"), "/p", mapper).code).toBe("NotFound");
    expect(classifyDownloadError(sdkError("cat: /p: Is a directory"), "/p", mapper).code).toBe("Invalid");
    expect(classifyDownloadError(sdkError("cat: /p: Permission denied"), "/p", mapper).code).toBe("Forbidden");
    expect(classifyDownloadError(sdkError("connection_closed"), "/p", mapper).code).toBe("Transient");
    expect(classifyDownloadError(sdkError("Sandbox process output gap: expected offset 0, received 5"), "/p", mapper).code).toBe("Transient");
    expect(classifyDownloadError(Object.assign(new Error("fetch failed"), { cause: new Error("ECONNRESET") }), "/p", mapper).code).toBe("Transient");
  });
});
