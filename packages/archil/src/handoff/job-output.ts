/**
 * Worker output handoff: a worker writes its results under its unique scratch directory
 * `/work/jobs/<jobId>/` plus a `job-output.json` (JobOutputManifest). The trusted server imports
 * them into the world disk under content hashes:
 *   - path safety (relative, no `..`, conservative charset), count / per-file / total size limits;
 *   - regular files only (symlinks refused);
 *   - every byte re-hashed and compared with the declared sha256 before storing;
 *   - idempotent: blobs already on the disk are skipped without downloading.
 */
import * as fs from "node:fs/promises";
import { resolve } from "node:path";
import { ContentHash, Id } from "@buildparty/protocol";
import { z } from "zod";
import { ForbiddenError, IntegrityError, InvalidError, LimitExceededError } from "../core/errors.js";
import { contentHash } from "../core/hash.js";
import { joinGuest, normalizeKey } from "../core/paths.js";
import type { CallOptions, SandboxProvider } from "../core/types.js";
import { assertConfined, isWithin } from "../local/fs-util.js";
import { BLOB_KIND_NAMES, type BlobKind } from "../world-disk/blob-kinds.js";
import type { WorldDisk } from "../world-disk/world-disk.js";

export const JOB_OUTPUT_MANIFEST_NAME = "job-output.json";
export const JOBS_GUEST_ROOT = "/work/jobs";

const RelPath = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/, "path must be relative with [A-Za-z0-9._-] segments")
  .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), "path may not contain '.' or '..' segments")
  .refine((p) => p !== JOB_OUTPUT_MANIFEST_NAME, "the manifest itself is not an output");

export const JobOutputFile = z.strictObject({
  path: RelPath,
  sha256: ContentHash,
  bytes: z.number().int().min(1),
  kind: z.enum(BLOB_KIND_NAMES),
  mime: z.string().min(1).max(100).optional(),
  /** Content hashes this file depends on (in this manifest or already on the disk). */
  dependsOn: z.array(ContentHash).max(256).default([]),
});
export type JobOutputFile = z.infer<typeof JobOutputFile>;

export const JobOutputManifest = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("job-output"),
  jobId: Id,
  files: z.array(JobOutputFile).max(10_000),
  createdAt: z.iso.datetime().optional(),
});
export type JobOutputManifest = z.infer<typeof JobOutputManifest>;

export interface ImportLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxManifestBytes: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxFiles: 200,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxManifestBytes: 256 * 1024,
};

/** Where the job's files are. */
export type JobOutputSource =
  /** A sandbox (Archil or local); files are read from `<root>/<jobId>/` (default `/work/jobs`). */
  | { kind: "sandbox"; provider: SandboxProvider; sandboxId: string; root?: string }
  /** A host directory that IS the job's scratch dir (its contents = `/work/jobs/<jobId>/`). */
  | { kind: "dir"; jobDir: string };

export interface ImportedFile {
  path: string;
  hash: string;
  kind: BlobKind;
  bytes: number;
  key: string;
  status: "imported" | "already-present";
}

export interface ImportResult {
  jobId: string;
  files: ImportedFile[];
  importedBytes: number;
}

function jobGuestDir(source: Extract<JobOutputSource, { kind: "sandbox" }>, jobId: string): string {
  return joinGuest(source.root ?? JOBS_GUEST_ROOT, Id.parse(jobId));
}

async function readFromSource(source: JobOutputSource, jobId: string, rel: string, maxBytes: number, o: CallOptions): Promise<Uint8Array> {
  normalizeKey(rel);
  if (source.kind === "sandbox") {
    const path = joinGuest(jobGuestDir(source, jobId), rel);
    return source.provider.download(source.sandboxId, path, { maxBytes, ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
  }
  const root = resolve(source.jobDir);
  const p = resolve(root, ...rel.split("/"));
  if (!isWithin(root, p) || p === root) throw new ForbiddenError(`output path escapes the job directory: ${rel}`);
  await assertConfined(root, p);
  const st = await fs.lstat(p);
  if (!st.isFile()) throw new ForbiddenError(`output ${rel} is not a regular file`);
  if (st.size > maxBytes) throw new LimitExceededError(`output ${rel} is ${st.size} bytes (limit ${maxBytes})`);
  return new Uint8Array(await fs.readFile(p));
}

/**
 * On sandboxes that can run arbitrary argv (Archil), refuse non-regular files (symlinks into the
 * mounted world, devices, ...) before downloading. `stat` does not follow links.
 */
async function assertRegularFilesInSandbox(source: Extract<JobOutputSource, { kind: "sandbox" }>, jobId: string, files: JobOutputFile[], o: CallOptions): Promise<void> {
  if (!source.provider.capabilities.arbitraryCommands || files.length === 0) return;
  const dir = jobGuestDir(source, jobId);
  const batchSize = 100;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const r = await source.provider.exec(source.sandboxId, ["stat", "-c", "%F|%s", "--", ...batch.map((f) => joinGuest(dir, f.path))], {
      timeoutMs: 60_000,
      maxOutputBytes: 64 * 1024,
      idempotent: true,
      label: "handoff.stat",
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (r.status !== "exited" || r.exitCode !== 0) throw new InvalidError(`stat of job outputs failed (${r.status}, exit ${r.exitCode ?? "-"}): some outputs are missing`);
    const lines = r.stdout.trim().split("\n");
    batch.forEach((f, j) => {
      const [type, size] = (lines[j] ?? "").split("|");
      if (type !== "regular file" && type !== "regular empty file") throw new ForbiddenError(`output ${f.path} is a ${type ?? "missing file"}, not a regular file`);
      if (Number(size) !== f.bytes) throw new IntegrityError(`output ${f.path} is ${size} bytes, manifest says ${f.bytes}`);
    });
  }
}

/** Read and validate `/work/jobs/<jobId>/job-output.json`. */
export async function readJobOutputManifest(source: JobOutputSource, jobId: string, o: CallOptions & { limits?: Partial<ImportLimits> } = {}): Promise<JobOutputManifest> {
  const limits = { ...DEFAULT_IMPORT_LIMITS, ...(o.limits ?? {}) };
  const bytes = await readFromSource(source, jobId, JOB_OUTPUT_MANIFEST_NAME, limits.maxManifestBytes, o);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new InvalidError("job-output.json is not UTF-8 JSON");
  }
  const m = parseManifest(value);
  if (m.jobId !== jobId) throw new InvalidError(`job-output.json is for job ${m.jobId}, expected ${jobId}`);
  return m;
}

function parseManifest(value: unknown): JobOutputManifest {
  const r = JobOutputManifest.safeParse(value);
  if (!r.success) {
    throw new InvalidError(`job output manifest is invalid: ${r.error.issues.slice(0, 3).map((i) => `${i.path.map(String).join(".") || "$"}: ${i.message}`).join("; ")}`);
  }
  return r.data;
}

/**
 * Import a job's outputs into `disk`. Validates the manifest and limits up front (nothing is
 * stored when the manifest is unacceptable), then downloads, verifies and stores each file.
 * Safe to call again after a partial failure: present blobs are skipped.
 */
export async function importJobOutputs(source: JobOutputSource, manifestInput: unknown, disk: WorldDisk, o: CallOptions & { limits?: Partial<ImportLimits> } = {}): Promise<ImportResult> {
  const limits = { ...DEFAULT_IMPORT_LIMITS, ...(o.limits ?? {}) };
  const manifest = parseManifest(manifestInput);
  if (manifest.files.length > limits.maxFiles) throw new LimitExceededError(`job declares ${manifest.files.length} files (limit ${limits.maxFiles})`);
  const seenPaths = new Set<string>();
  let total = 0;
  for (const f of manifest.files) {
    const lower = f.path.toLowerCase();
    if (seenPaths.has(lower)) throw new InvalidError(`duplicate output path ${f.path}`);
    seenPaths.add(lower);
    if (f.bytes > limits.maxFileBytes) throw new LimitExceededError(`output ${f.path} is ${f.bytes} bytes (limit ${limits.maxFileBytes})`);
    total += f.bytes;
  }
  if (total > limits.maxTotalBytes) throw new LimitExceededError(`job outputs total ${total} bytes (limit ${limits.maxTotalBytes})`);

  const declared = new Set(manifest.files.map((f) => f.sha256));
  for (const f of manifest.files) {
    for (const d of f.dependsOn) {
      if (!declared.has(d) && !(await disk.hasBlob(d, undefined, o))) throw new InvalidError(`output ${f.path} depends on ${d.slice(0, 19)}…, which is neither in this job nor on the disk`);
    }
  }

  // Idempotency: skip what is already stored (no download at all).
  const todo: JobOutputFile[] = [];
  const results: ImportedFile[] = [];
  for (const f of manifest.files) {
    const loc = await disk.locateBlob(f.sha256, [f.kind], o);
    if (loc) results.push({ path: f.path, hash: f.sha256, kind: f.kind, bytes: f.bytes, key: loc.key, status: "already-present" });
    else todo.push(f);
  }
  if (source.kind === "sandbox") await assertRegularFilesInSandbox(source, manifest.jobId, todo, o);

  let importedBytes = 0;
  for (const f of todo) {
    const bytes = await readFromSource(source, manifest.jobId, f.path, f.bytes, o);
    if (bytes.byteLength !== f.bytes) throw new IntegrityError(`output ${f.path} is ${bytes.byteLength} bytes, manifest says ${f.bytes}`);
    const actual = contentHash(bytes);
    if (actual !== f.sha256) throw new IntegrityError(`output ${f.path} hash mismatch (declared ${f.sha256.slice(0, 19)}…, got ${actual.slice(0, 19)}…)`);
    const put = await disk.putBlob(f.kind, bytes, { ...o, ...(f.mime ? { mime: f.mime } : {}) });
    if (put.hash !== f.sha256) throw new IntegrityError(`stored hash of ${f.path} differs from the declared hash`);
    importedBytes += bytes.byteLength;
    results.push({ path: f.path, hash: f.sha256, kind: f.kind, bytes: f.bytes, key: put.key, status: put.created ? "imported" : "already-present" });
  }
  const order = new Map(manifest.files.map((f, i) => [f.path, i] as const));
  results.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
  return { jobId: manifest.jobId, files: results, importedBytes };
}
