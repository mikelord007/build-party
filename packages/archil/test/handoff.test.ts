import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandboxProvider, LocalStorageProvider, WorldDisk, contentHash, importJobOutputs, readJobOutputManifest, type JobOutputManifest } from "../src/index.js";
import { glb, png } from "./fixtures/world.js";

const RUNNER = fileURLToPath(new URL("./fixtures/runner.mjs", import.meta.url));

let base: string;
let disk: WorldDisk;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "bp-archil-handoff-"));
  const storage = new LocalStorageProvider({ root: join(base, "disks") });
  disk = new WorldDisk(storage, { diskId: (await storage.createDisk("bp-test-handoff")).diskId });
});
afterAll(() => rm(base, { recursive: true, force: true }));

async function jobDir(jobId: string, files: Record<string, Uint8Array | string>): Promise<string> {
  const dir = join(base, "jobs", jobId);
  for (const [rel, data] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), data);
  }
  return dir;
}

const entry = (path: string, data: Uint8Array | string, kind: JobOutputManifest["files"][number]["kind"], dependsOn: string[] = []) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return { path, sha256: contentHash(bytes), bytes: bytes.byteLength, kind, dependsOn };
};

describe("importJobOutputs", () => {
  it("imports from a job dir under content hashes, verifying each file; idempotent on retry", async () => {
    const model = glb("castle");
    const thumb = png("castle-thumb");
    const dir = await jobDir("job_a", { "out/castle.glb": model, "out/thumb.png": thumb, "out/recipe.json": "{\"r\":1}" });
    const manifest = {
      schemaVersion: 1,
      kind: "job-output",
      jobId: "job_a",
      files: [entry("out/castle.glb", model, "model"), entry("out/thumb.png", thumb, "preview"), entry("out/recipe.json", "{\"r\":1}", "recipe", [contentHash(model)])],
    };
    const r1 = await importJobOutputs({ kind: "dir", jobDir: dir }, manifest, disk);
    expect(r1.files.map((f) => f.status)).toEqual(["imported", "imported", "imported"]);
    expect(r1.files[0]!.key).toBe(`models/${contentHash(model).slice(7)}.glb`);
    expect(await disk.getBlob(contentHash(model))).toEqual(model);
    const r2 = await importJobOutputs({ kind: "dir", jobDir: dir }, manifest, disk);
    expect(r2.files.every((f) => f.status === "already-present")).toBe(true);
    expect(r2.importedBytes).toBe(0);
  });

  it("refuses a hash mismatch and stores nothing for that file", async () => {
    const dir = await jobDir("job_b", { "m.glb": glb("real") });
    const manifest = { schemaVersion: 1, kind: "job-output", jobId: "job_b", files: [{ ...entry("m.glb", glb("real"), "model"), sha256: contentHash(glb("claimed")) }] };
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, manifest, disk)).rejects.toMatchObject({ code: "Integrity" });
    expect(await disk.hasBlob(contentHash(glb("real")))).toBe(false);
  });

  it("enforces path safety, count and size limits before touching anything", async () => {
    const dir = await jobDir("job_c", { "a.glb": glb("a") });
    const mk = (files: unknown[]) => ({ schemaVersion: 1, kind: "job-output", jobId: "job_c", files });
    for (const bad of ["../a.glb", "/abs.glb", "a/../../x.glb", "a\\b.glb", "job-output.json", "a//b.glb", "."]) {
      await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([{ ...entry("a.glb", glb("a"), "model"), path: bad }]), disk), bad).rejects.toMatchObject({ code: "Invalid" });
    }
    const one = entry("a.glb", glb("a"), "model");
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([one, one]), disk)).rejects.toMatchObject({ code: "Invalid" });
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([one]), disk, { limits: { maxFiles: 0 } })).rejects.toMatchObject({ code: "LimitExceeded" });
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([one]), disk, { limits: { maxFileBytes: 2 } })).rejects.toMatchObject({ code: "LimitExceeded" });
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([one]), disk, { limits: { maxTotalBytes: 2 } })).rejects.toMatchObject({ code: "LimitExceeded" });
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, mk([{ ...one, dependsOn: [contentHash(glb("ghost"))] }]), disk)).rejects.toMatchObject({ code: "Invalid" });
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, { ...mk([one]), extra: 1 }, disk)).rejects.toMatchObject({ code: "Invalid" });
    expect(await disk.hasBlob(one.sha256)).toBe(false);
  });

  it("refuses a file that is larger than declared, and symlink escapes", async (ctx) => {
    const dir = await jobDir("job_d", { "big.glb": glb("bigger than declared") });
    const lie = { ...entry("big.glb", glb("bigger than declared"), "model"), bytes: 6 };
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, { schemaVersion: 1, kind: "job-output", jobId: "job_d", files: [lie] }, disk)).rejects.toMatchObject({ code: "LimitExceeded" });
    const outside = join(base, "outside-dir");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "x.glb"), glb("x"));
    try {
      await symlink(outside, join(dir, "link"), "junction");
    } catch {
      return ctx.skip();
    }
    const m = { schemaVersion: 1, kind: "job-output", jobId: "job_d", files: [entry("link/x.glb", glb("x"), "model")] };
    await expect(importJobOutputs({ kind: "dir", jobDir: dir }, m, disk)).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("imports from a sandbox's /work/jobs/<jobId> (local runner) including its job-output.json", async () => {
    const sbx = new LocalSandboxProvider({ scratchRoot: join(base, "sbx"), runners: { "bp-worker": RUNNER } });
    const id = (await sbx.create({ image: "bp-worker" })).id;
    try {
      const r = await sbx.exec(id, ["bp-worker", "write-job", "job_e", "out/a.json={\"a\":1}"], { timeoutMs: 10_000, maxOutputBytes: 10_000 });
      expect(r.exitCode).toBe(0);
      const manifest = { schemaVersion: 1, kind: "job-output", jobId: "job_e", files: [entry("out/a.json", "{\"a\":1}", "object")] };
      await sbx.upload(id, "/work/jobs/job_e/job-output.json", new TextEncoder().encode(JSON.stringify(manifest)), { maxBytes: 10_000 });
      const source = { kind: "sandbox" as const, provider: sbx, sandboxId: id };
      const read = await readJobOutputManifest(source, "job_e");
      expect(read.files).toHaveLength(1);
      await expect(readJobOutputManifest(source, "job_other")).rejects.toBeTruthy();
      const res = await importJobOutputs(source, read, disk);
      expect(res.files[0]).toMatchObject({ status: "imported", kind: "object" });
    } finally {
      await sbx.destroy(id);
    }
  });
});
