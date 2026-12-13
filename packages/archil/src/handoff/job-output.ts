/**
 * Worker output handoff: a worker writes its results under its unique scratch directory
 * `/work/jobs/<jobId>/` plus a `job-output.json` (JobOutputManifest). The trusted server imports
 * them into the world disk under content hashes:
 *   - path safety (relative, no `..`, conservative charset), count / per-file / total size limits;
 *   - regular files only (symlinks refused);
 *   - every byte re-hashed and compared with the declared sha256 before storing;
 *   - idempotent: blobs already on the disk are skipped without downloading.
 *
 * Speed (Archil round trips are ~250 ms each, so the import is built around few, concurrent calls):
 *   1. one concurrent round of `stat`s on the world disk: which outputs are already stored, and
 *      whether `dependsOn` hashes outside the job exist;
 *   2. on sandboxes that run argv (Archil): ONE `node -e <fixed script> -- <dir> <args...>` exec
 *      lstat()s, opens (O_NOFOLLOW), fstat()s and sha256-hashes every output inside the job dir and,
 *      for outputs that are not stored yet, returns their bytes base64-encoded in the same exec
 *      ("packed" transfer, bounded by `packMaxBytes`). Nothing user-supplied is interpolated into
 *      code: the script is a constant, paths are argv. When `node` is missing the import falls back
 *      to `stat` + per-file downloads;
 *   3. bounded-concurrency (default 6) download (if not packed) -> local length + sha256 check ->
 *      create-only `putBlob` per file.
 * A stored blob is skipped only when it exists with the declared size AND (when the sandbox can be
 * probed) the sandbox-side hash equals the manifest hash. Every transferred byte is re-hashed on
 * the server; the guest's answers are never trusted for integrity.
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
import { BLOB_KIND_NAMES, blobLookupKinds, type BlobKind } from "../world-disk/blob-kinds.js";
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

/**
 * Fields a worker's `job-output.json` carries beyond what the import needs (the worker's
 * `WorkerJobOutput` is a superset of this manifest). They are accepted, loosely typed and
 * preserved as-is so callers can pass the worker output straight in; they never influence
 * what gets imported, except `status`: a job that did not finish `ok` is not imported.
 */
export const JobOutputExtras = {
  status: z.enum(["ok", "failed", "cancelled"]).optional(),
  exitCode: z.number().int().min(0).max(255).optional(),
  tool: z.string().max(40).optional(),
  toolVersion: z.number().int().min(0).optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.string().max(80).optional(), message: z.string().max(2000).optional() }).optional(),
  worker: z
    .looseObject({
      version: z.string().max(40).optional(),
      runnerSha256: ContentHash.nullable().optional(),
      node: z.string().max(40).optional(),
      platform: z.string().max(40).optional(),
      blender: z.string().max(80).nullable().optional(),
    })
    .optional(),
  inputSha256: ContentHash.nullable().optional(),
  resumedSteps: z.array(z.string().max(60)).max(64).optional(),
  timings: z.looseObject({ totalMs: z.number().min(0).optional(), steps: z.array(z.unknown()).max(64).optional() }).optional(),
};

/**
 * `job-output.json`. Strict where it matters for import (schemaVersion, kind, jobId, files and every
 * file entry); the worker's extra fields (`JobOutputExtras`) are accepted and preserved; anything
 * else is still refused.
 */
export const JobOutputManifest = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("job-output"),
  jobId: Id,
  files: z.array(JobOutputFile).max(10_000),
  createdAt: z.iso.datetime().optional(),
  ...JobOutputExtras,
});
export type JobOutputManifest = z.infer<typeof JobOutputManifest>;
/** What callers may pass (e.g. the worker's full `WorkerJobOutput`). */
export type JobOutputManifestInput = z.input<typeof JobOutputManifest>;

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

export interface ImportStats {
  /** How sandbox outputs were checked: one node exec, `stat` fallback, or none (dir / local runner). */
  probe: "node" | "stat" | "none";
  /** Outputs whose bytes came back inside the probe exec. */
  packedFiles: number;
  /** Outputs fetched with a per-file download / read. */
  downloadedFiles: number;
  /** Outputs already stored on the disk (not transferred). */
  skippedFiles: number;
  concurrency: number;
  /** Wall-clock milliseconds of the whole import. */
  ms: number;
}

export interface ImportResult {
  jobId: string;
  files: ImportedFile[];
  importedBytes: number;
  stats?: ImportStats;
}

export interface ImportOptions extends CallOptions {
  limits?: Partial<ImportLimits>;
  /** Files processed concurrently (stat / download / verify / put). Default 6, 1-32. */
  concurrency?: number;
  /** `auto` (default): packed transfer in the probe exec when possible. `per-file`: always download each file. */
  transfer?: "auto" | "per-file";
  /** Upper bound on bytes returned inside the probe exec (before base64). Default 256 KiB. */
  packMaxBytes?: number;
  /** Program used for the probe on sandboxes that run argv. Default `node`; `false` = use `stat`. */
  probeNode?: string | false;
}

export const DEFAULT_IMPORT_CONCURRENCY = 6;
/**
 * Live (2026-12): one 1 MB packed exec took ~2.4 s while six parallel `cat` downloads of the same
 * bytes were faster; small outputs are where packing saves round trips. Large outputs download in
 * parallel instead.
 */
export const DEFAULT_PACK_MAX_BYTES = 256 * 1024;

function jobGuestDir(source: Extract<JobOutputSource, { kind: "sandbox" }>, jobId: string): string {
  return joinGuest(source.root ?? JOBS_GUEST_ROOT, Id.parse(jobId));
}

function callOpts(o: CallOptions): CallOptions {
  return { ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) };
}

async function readFromSource(source: JobOutputSource, jobId: string, rel: string, maxBytes: number, o: CallOptions): Promise<Uint8Array> {
  normalizeKey(rel);
  if (source.kind === "sandbox") {
    const path = joinGuest(jobGuestDir(source, jobId), rel);
    return source.provider.download(source.sandboxId, path, { maxBytes, ...callOpts(o) });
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

/** Run `fn` over `items` with at most `limit` in flight; stops launching after the first failure. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed: { error: unknown } | undefined;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failed) throw failed.error;
  return out;
}

/**
 * Fallback check for sandboxes without `node`: refuse non-regular files (symlinks into the mounted
 * world, devices, ...) before downloading. `stat` does not follow links.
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

/**
 * The probe, executed in the guest as `node -e PROBE_SCRIPT -- <jobDir> <maxFileBytes> <packBudget>
 * <pack:bytes:relPath>...`. A constant: no value is ever spliced into it. For each output it prints
 * one JSON line `{i, t, size?, sha256?, data?}` where `t` is file | symlink | dir | other | escape |
 * changed | missing | error. Regular files only: the final component is lstat()ed and opened with
 * O_NOFOLLOW|O_NONBLOCK (no FIFO hangs), the fd is fstat()ed and must be the lstat()ed inode, and
 * its realpath must stay inside the job dir's realpath (no symlinked parent dirs into /mnt/world).
 * Files are hashed only when their size equals the declared size; bytes are returned only for
 * outputs flagged `1` while the pack budget lasts.
 */
export const PROBE_SCRIPT = [
  '"use strict";',
  'const fs=require("fs"),path=require("path"),crypto=require("crypto");',
  "const a=process.argv.slice(1);",
  "const dir=a[0],max=Number(a[1]);let budget=Number(a[2]);const specs=a.slice(3);",
  'const out=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");',
  "let root;",
  'try{if(!fs.lstatSync(dir).isDirectory())throw new Error("nodir");root=fs.realpathSync(dir);}catch(e){process.stderr.write("job dir missing\\n");process.exit(3);}',
  "const C=fs.constants;",
  "for(let i=0;i<specs.length;i++){",
  ' const s=specs[i],c1=s.indexOf(":"),c2=s.indexOf(":",c1+1);',
  " const pack=s.slice(0,c1)===\"1\",want=Number(s.slice(c1+1,c2)),rel=s.slice(c2+1);",
  " const r={i};",
  " try{",
  "  const p=path.join(root,...rel.split(\"/\"));",
  "  const l=fs.lstatSync(p);",
  '  if(l.isSymbolicLink())r.t="symlink";else if(l.isDirectory())r.t="dir";else if(!l.isFile())r.t="other";',
  "  else{",
  "   const real=fs.realpathSync(p);",
  '   if(!real.startsWith(root+path.sep))r.t="escape";',
  "   else{",
  "    const fd=fs.openSync(real,C.O_RDONLY|(C.O_NOFOLLOW||0)|(C.O_NONBLOCK||0));",
  "    try{",
  "     const st=fs.fstatSync(fd);",
  '     if(!st.isFile())r.t="other";',
  '     else if(st.dev!==l.dev||st.ino!==l.ino)r.t="changed";',
  "     else{",
  '      r.t="file";r.size=st.size;',
  "      if(st.size===want&&st.size<=max){",
  "       const buf=Buffer.alloc(st.size);let off=0;",
  "       while(off<st.size){const n=fs.readSync(fd,buf,off,st.size-off,off);if(n<=0)break;off+=n;}",
  "       if(off===st.size){",
  '        r.sha256=crypto.createHash("sha256").update(buf).digest("hex");',
  '        if(pack&&st.size<=budget){budget-=st.size;r.data=buf.toString("base64");}',
  "       }",
  "      }",
  "     }",
  "    }finally{fs.closeSync(fd);}",
  "   }",
  "  }",
  ' }catch(e){r.t=e&&e.code==="ENOENT"?"missing":"error";r.code=String((e&&e.code)||"").slice(0,24);}',
  " out(r);",
  "}",
].join("\n");

interface ProbeEntry {
  t: string;
  size?: number;
  sha256?: string;
  data?: string;
  code?: string;
}

/** Run the probe. Returns null when the guest has no `node` (exit 127): callers fall back to `stat`. */
async function probeSandbox(source: Extract<JobOutputSource, { kind: "sandbox" }>, jobId: string, files: JobOutputFile[], pack: Set<number>, maxFileBytes: number, packBudget: number, node: string, o: CallOptions): Promise<ProbeEntry[] | null> {
  const dir = jobGuestDir(source, jobId);
  const specs = files.map((f, i) => `${pack.has(i) ? 1 : 0}:${f.bytes}:${normalizeKey(f.path)}`);
  const packBytes = files.reduce((a, f, i) => a + (pack.has(i) ? f.bytes : 0), 0);
  const maxOutputBytes = 64 * 1024 + files.length * 512 + Math.ceil(Math.min(packBytes, packBudget) / 3) * 4 + 4 * files.length;
  const r = await source.provider.exec(source.sandboxId, [node, "-e", PROBE_SCRIPT, "--", dir, String(maxFileBytes), String(packBudget), ...specs], {
    timeoutMs: o.timeoutMs ?? 120_000,
    maxOutputBytes,
    idempotent: true,
    label: "handoff.probe",
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (r.status === "exited" && r.exitCode === 127) return null;
  if (r.status === "exited" && r.exitCode === 3) throw new InvalidError(`job directory for ${jobId} is missing or not a directory: outputs are missing`);
  if (r.status !== "exited" || r.exitCode !== 0) throw new InvalidError(`probe of job outputs failed (${r.status}, exit ${r.exitCode ?? "-"})`);
  const entries = new Array<ProbeEntry | undefined>(files.length);
  for (const line of r.stdout.split("\n")) {
    if (!line) continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      throw new IntegrityError("probe output is not JSON lines");
    }
    const e = v as { i?: unknown; t?: unknown; size?: unknown; sha256?: unknown; data?: unknown; code?: unknown };
    if (typeof e.i !== "number" || !Number.isInteger(e.i) || e.i < 0 || e.i >= files.length || entries[e.i] || typeof e.t !== "string") throw new IntegrityError("probe output is malformed");
    if (e.size !== undefined && (typeof e.size !== "number" || !Number.isSafeInteger(e.size) || e.size < 0)) throw new IntegrityError("probe output has a bad size");
    if (e.sha256 !== undefined && (typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256))) throw new IntegrityError("probe output has a bad hash");
    if (e.data !== undefined && (typeof e.data !== "string" || !pack.has(e.i))) throw new IntegrityError("probe returned bytes that were not requested");
    entries[e.i] = {
      t: e.t,
      ...(typeof e.size === "number" ? { size: e.size } : {}),
      ...(typeof e.sha256 === "string" ? { sha256: e.sha256 } : {}),
      ...(typeof e.data === "string" ? { data: e.data } : {}),
      ...(typeof e.code === "string" ? { code: e.code.slice(0, 24) } : {}),
    };
  }
  if (entries.some((x) => !x)) throw new IntegrityError("probe output is incomplete");
  return entries as ProbeEntry[];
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

/** Validate a job output manifest (or a worker's full job-output.json). Throws `InvalidError`. */
export function parseJobOutputManifest(value: unknown): JobOutputManifest {
  return parseManifest(value);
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
 * stored when the manifest is unacceptable; on sandboxes that can be probed, nothing is stored when
 * ANY output is not a regular file of the declared size and hash), then transfers, verifies and
 * stores the missing files with bounded concurrency. Safe to call again after a partial failure:
 * present blobs are skipped.
 */
export async function importJobOutputs(source: JobOutputSource, manifestInput: unknown, disk: WorldDisk, o: ImportOptions = {}): Promise<ImportResult> {
  const t0 = performance.now();
  const limits = { ...DEFAULT_IMPORT_LIMITS, ...(o.limits ?? {}) };
  const manifest = parseManifest(manifestInput);
  if (manifest.status !== undefined && manifest.status !== "ok") throw new InvalidError(`job ${manifest.jobId} finished with status ${manifest.status}: its outputs are not imported`);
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
  const concurrency = Math.max(1, Math.min(32, Math.floor(o.concurrency ?? DEFAULT_IMPORT_CONCURRENCY)));
  const call = callOpts(o);
  const files = manifest.files;

  // 1. One concurrent round on the world disk: external dependencies + what is already stored.
  const declared = new Set(files.map((f) => f.sha256));
  const external = [...new Set(files.flatMap((f) => f.dependsOn).filter((d) => !declared.has(d)))];
  const [depFound, stored] = await Promise.all([
    mapLimit(external, concurrency, (d) => disk.hasBlob(d, undefined, call)),
    mapLimit(files, concurrency, (f) => disk.statBlob(f.sha256, blobLookupKinds(f.kind), call)),
  ]);
  const missingDeps = new Set(external.filter((_, i) => !depFound[i]));
  for (const f of files) {
    const d = f.dependsOn.find((x) => missingDeps.has(x));
    if (d) throw new InvalidError(`output ${f.path} depends on ${d.slice(0, 19)}…, which is neither in this job nor on the disk`);
  }
  const present = files.map((f, i) => stored[i] !== null && stored[i]!.size === f.bytes);

  // 2. Sandboxes that run argv: one probe exec (types, sizes, hashes; bytes of missing outputs).
  let probe: "node" | "stat" | "none" = "none";
  const packed = new Map<number, Uint8Array>();
  if (source.kind === "sandbox" && source.provider.capabilities.arbitraryCommands && files.length > 0) {
    const packBudget = o.transfer === "per-file" ? 0 : Math.max(0, o.packMaxBytes ?? DEFAULT_PACK_MAX_BYTES);
    const pack = new Set<number>();
    let budget = packBudget;
    files.forEach((f, i) => {
      if (!present[i] && f.bytes <= budget) {
        pack.add(i);
        budget -= f.bytes;
      }
    });
    const entries = o.probeNode === false ? null : await probeSandbox(source, manifest.jobId, files, pack, limits.maxFileBytes, packBudget, o.probeNode ?? "node", o);
    if (entries) {
      probe = "node";
      // Validate everything before storing anything.
      files.forEach((f, i) => {
        const e = entries[i]!;
        if (e.t === "missing") throw new InvalidError(`output ${f.path} is missing in the sandbox`);
        if (e.t === "error") throw new InvalidError(`output ${f.path} could not be read in the sandbox (${e.code ?? "error"})`);
        if (e.t !== "file") throw new ForbiddenError(`output ${f.path} is a ${e.t === "escape" ? "path escaping the job directory" : e.t === "changed" ? "file that changed while being read" : e.t}, not a regular file`);
        if (e.size !== f.bytes) throw new IntegrityError(`output ${f.path} is ${e.size} bytes, manifest says ${f.bytes}`);
        if (`sha256:${e.sha256 ?? ""}` !== f.sha256) throw new IntegrityError(`output ${f.path} hash mismatch in the sandbox (declared ${f.sha256.slice(0, 19)}…)`);
        if (e.data !== undefined) packed.set(i, new Uint8Array(Buffer.from(e.data, "base64")));
      });
    } else {
      probe = "stat";
      await assertRegularFilesInSandbox(source, manifest.jobId, files.filter((_, i) => !present[i]), o);
    }
  }

  // 3. Transfer (unless packed), verify locally, store: bounded concurrency across files.
  const results = new Array<ImportedFile>(files.length);
  const todo: number[] = [];
  files.forEach((f, i) => {
    if (present[i]) results[i] = { path: f.path, hash: f.sha256, kind: f.kind, bytes: f.bytes, key: stored[i]!.key, status: "already-present" };
    else todo.push(i);
  });
  let importedBytes = 0;
  let downloadedFiles = 0;
  await mapLimit(todo, concurrency, async (i) => {
    const f = files[i]!;
    let bytes = packed.get(i);
    if (!bytes) {
      bytes = await readFromSource(source, manifest.jobId, f.path, f.bytes, o);
      downloadedFiles++;
    }
    if (bytes.byteLength !== f.bytes) throw new IntegrityError(`output ${f.path} is ${bytes.byteLength} bytes, manifest says ${f.bytes}`);
    const actual = contentHash(bytes);
    if (actual !== f.sha256) throw new IntegrityError(`output ${f.path} hash mismatch (declared ${f.sha256.slice(0, 19)}…, got ${actual.slice(0, 19)}…)`);
    const put = await disk.putBlob(f.kind, bytes, { ...call, ...(f.mime ? { mime: f.mime } : {}) });
    if (put.hash !== f.sha256) throw new IntegrityError(`stored hash of ${f.path} differs from the declared hash`);
    importedBytes += bytes.byteLength;
    results[i] = { path: f.path, hash: f.sha256, kind: f.kind, bytes: f.bytes, key: put.key, status: put.created ? "imported" : "already-present" };
  });
  return {
    jobId: manifest.jobId,
    files: results,
    importedBytes,
    stats: { probe, packedFiles: packed.size, downloadedFiles, skippedFiles: files.length - todo.length, concurrency, ms: Math.round(performance.now() - t0) },
  };
}
