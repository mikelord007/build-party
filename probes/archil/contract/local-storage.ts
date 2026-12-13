/**
 * LOCAL filesystem StorageProvider — a development/test double.
 *
 * THIS IS NOT ARCHIL. It imitates the *contract* Archil offers (see
 * contract/types.ts) on a plain directory tree so the app and the contract
 * suite can run without credentials. Nothing here talks to a network.
 *
 * Layout under `root`:
 *   <diskId>/meta.json                         { name, createdAt, provider: "LOCAL" }
 *   <diskId>/fs/<fsName>/data/<key>            live files (fsName "_root" or a branch name)
 *   <diskId>/fs/<fsName>/tmp/                  temp files for atomic replace
 *   <diskId>/fs/<fsName>/checkpoints/<name>/   { manifest.json, data/ } immutable snapshot
 *   <diskId>/fs/<fsName>/lineage.json          branches only: { fromCheckpoint, fromBranch, createdAt }
 *
 * Snapshots hard-link files where the filesystem allows it (copy otherwise).
 * That is safe only because every write in this provider REPLACES the
 * directory entry (temp file + rename) instead of modifying a file in place,
 * so a linked snapshot inode is never mutated.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants as fsc } from "node:fs";
import * as fs from "node:fs/promises";
// Keys are always posix ("a/b/c"); they are split and re-joined with the native separator.
import { join, dirname } from "node:path";
import type {
  BranchInfo,
  CheckpointRef,
  FlushResult,
  ListResult,
  ObjectStat,
  StorageCapabilities,
  StorageProvider,
  WorldRef,
} from "./types.ts";

const ROOT_FS = "_root";
const NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

export class LocalStorageError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "conflict" | "invalid",
  ) {
    super(message);
    this.name = "LocalStorageError";
  }
}

function assertName(kind: string, name: string): void {
  if (!NAME_RE.test(name)) throw new LocalStorageError(`${kind} name must be 1-100 letters, digits, '-' or '_': ${JSON.stringify(name)}`, "invalid");
}

/** Validate an object key and return it in posix form. */
export function normalizeKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) throw new LocalStorageError("key must be a non-empty string", "invalid");
  if (key.includes("\\") || key.includes("\0")) throw new LocalStorageError(`invalid character in key ${JSON.stringify(key)}`, "invalid");
  if (key.startsWith("/")) throw new LocalStorageError(`key must be relative: ${JSON.stringify(key)}`, "invalid");
  const parts = key.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new LocalStorageError(`key has empty, '.' or '..' segment: ${JSON.stringify(key)}`, "invalid");
  return parts.join("/");
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const toBytes = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : d);

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p, fsc.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir: string, base = ""): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: string[] = [];
  for (const ent of entries) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...(await walk(join(dir, ent.name), rel)));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

/** Hard-link (or copy) every file of `src` into `dst`. Returns the mode used. */
async function snapshotTree(src: string, dst: string): Promise<"hardlink" | "copy" | "mixed"> {
  const files = await walk(src);
  let links = 0;
  let copies = 0;
  await fs.mkdir(dst, { recursive: true });
  for (const rel of files) {
    const from = join(src, ...rel.split("/"));
    const to = join(dst, ...rel.split("/"));
    await fs.mkdir(dirname(to), { recursive: true });
    try {
      await fs.link(from, to);
      links++;
    } catch {
      await fs.copyFile(from, to, fsc.COPYFILE_EXCL);
      copies++;
    }
  }
  if (copies === 0) return "hardlink";
  return links === 0 ? "copy" : "mixed";
}

export class LocalStorageProvider implements StorageProvider {
  readonly capabilities: StorageCapabilities = {
    provider: "local",
    atomicReplace: true,
    tempRename: true,
    checkpoints: true,
    branches: true,
    nestedBranches: true,
    readAtCheckpoint: true,
    deleteCheckpointOrBranch: false,
    mergeBranch: false,
  };

  constructor(readonly root: string) {}

  // ---------------------------------------------------------------- paths
  private diskDir(diskId: string): string {
    if (!/^local-[0-9a-f]{16}$/.test(diskId)) throw new LocalStorageError(`not a LOCAL world id: ${diskId}`, "invalid");
    return join(this.root, diskId);
  }
  private fsDir(ref: WorldRef): string {
    return join(this.diskDir(ref.diskId), "fs", ref.branch ?? ROOT_FS);
  }
  private dataPath(ref: WorldRef, key: string): string {
    return join(this.fsDir(ref), "data", ...normalizeKey(key).split("/"));
  }
  private async assertFs(ref: WorldRef): Promise<void> {
    if (!(await exists(join(this.fsDir(ref), "data")))) {
      throw new LocalStorageError(`world ${ref.diskId}${ref.branch ? `@${ref.branch}` : ""} not found`, "not_found");
    }
  }

  // ------------------------------------------------------------ lifecycle
  async createWorld(name: string): Promise<WorldRef> {
    assertName("world", name);
    const diskId = `local-${randomBytes(8).toString("hex")}`;
    const dir = this.diskDir(diskId);
    await fs.mkdir(join(dir, "fs", ROOT_FS, "data"), { recursive: true });
    await fs.mkdir(join(dir, "fs", ROOT_FS, "tmp"), { recursive: true });
    await fs.writeFile(join(dir, "meta.json"), JSON.stringify({ provider: "LOCAL (not Archil)", name, createdAt: new Date().toISOString() }, null, 2));
    return { diskId, name };
  }

  async getWorld(diskId: string): Promise<WorldRef> {
    const metaPath = join(this.diskDir(diskId), "meta.json");
    if (!(await exists(metaPath))) throw new LocalStorageError(`world ${diskId} not found`, "not_found");
    const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as { name: string };
    return { diskId, name: meta.name };
  }

  async deleteWorld(ref: WorldRef): Promise<void> {
    if (ref.branch) throw new LocalStorageError("branches cannot be deleted individually (matches Archil)", "invalid");
    await fs.rm(this.diskDir(ref.diskId), { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- files
  async read(ref: WorldRef, key: string): Promise<Uint8Array> {
    await this.assertFs(ref);
    try {
      return new Uint8Array(await fs.readFile(this.dataPath(ref, key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new LocalStorageError(`no such key ${key}`, "not_found");
      throw e;
    }
  }

  async stat(ref: WorldRef, key: string): Promise<ObjectStat | null> {
    await this.assertFs(ref);
    const p = this.dataPath(ref, key);
    try {
      const st = await fs.stat(p);
      if (!st.isFile()) return null;
      const body = await fs.readFile(p);
      return { key: normalizeKey(key), size: st.size, etag: `"${createHash("md5").update(body).digest("hex")}"`, modifiedAt: st.mtime };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  /** Plain write. Still replace-by-rename so hard-linked checkpoints are never mutated. */
  async write(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat> {
    return this.writeAtomic(ref, key, data);
  }

  async writeAtomic(ref: WorldRef, key: string, data: Uint8Array | string): Promise<ObjectStat> {
    await this.assertFs(ref);
    const bytes = toBytes(data);
    const target = this.dataPath(ref, key);
    const tmpDir = join(this.fsDir(ref), "tmp");
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.mkdir(dirname(target), { recursive: true });
    const tmp = join(tmpDir, `${randomBytes(8).toString("hex")}.part`);
    const fh = await fs.open(tmp, "wx");
    try {
      await fh.writeFile(bytes);
      await fh.sync(); // data durable before it becomes visible
    } finally {
      await fh.close();
    }
    try {
      await fs.rename(tmp, target);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
    const st = await this.stat(ref, key);
    if (!st) throw new Error("write vanished");
    return st;
  }

  async list(ref: WorldRef, prefix = "", opts?: { recursive?: boolean }): Promise<ListResult> {
    await this.assertFs(ref);
    const all = (await walk(join(this.fsDir(ref), "data"))).filter((k) => k.startsWith(prefix)).sort();
    const objects: ObjectStat[] = [];
    const prefixes = new Set<string>();
    for (const k of all) {
      const rest = k.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (!opts?.recursive && slash >= 0) {
        prefixes.add(prefix + rest.slice(0, slash + 1));
        continue;
      }
      const st = await fs.stat(join(this.fsDir(ref), "data", ...k.split("/")));
      objects.push({ key: k, size: st.size, modifiedAt: st.mtime });
    }
    return { objects, prefixes: [...prefixes].sort() };
  }

  async remove(ref: WorldRef, key: string): Promise<void> {
    await this.assertFs(ref);
    await fs.rm(this.dataPath(ref, key), { force: true }); // idempotent, like S3 DeleteObject
  }

  async flush(ref: WorldRef): Promise<FlushResult> {
    await this.assertFs(ref);
    return { kind: "noop-already-committed" }; // every write fsyncs before rename
  }

  // -------------------------------------------------------------- history
  private ckptDir(ref: WorldRef, name: string): string {
    return join(this.fsDir(ref), "checkpoints", name);
  }

  async checkpoint(ref: WorldRef, name: string): Promise<CheckpointRef> {
    assertName("checkpoint", name);
    await this.assertFs(ref);
    const dir = this.ckptDir(ref, name);
    if (await exists(dir)) throw new LocalStorageError(`checkpoint ${name} already exists on this branch`, "conflict");
    const staging = `${dir}.staging-${randomBytes(4).toString("hex")}`;
    const mode = await snapshotTree(join(this.fsDir(ref), "data"), join(staging, "data"));
    const files: Record<string, string> = {};
    for (const k of await walk(join(staging, "data"))) files[k] = sha256(await fs.readFile(join(staging, "data", ...k.split("/"))));
    const createdAt = new Date();
    await fs.writeFile(join(staging, "manifest.json"), JSON.stringify({ name, createdAt: createdAt.toISOString(), mode, files }, null, 2));
    await fs.rename(staging, dir); // checkpoint appears atomically
    return { name, world: ref, createdAt };
  }

  async readAtCheckpoint(ref: WorldRef, checkpoint: string, key: string): Promise<Uint8Array> {
    assertName("checkpoint", checkpoint);
    const dir = this.ckptDir(ref, checkpoint);
    if (!(await exists(dir))) throw new LocalStorageError(`checkpoint ${checkpoint} not found`, "not_found");
    try {
      return new Uint8Array(await fs.readFile(join(dir, "data", ...normalizeKey(key).split("/"))));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new LocalStorageError(`no such key ${key} at ${checkpoint}`, "not_found");
      throw e;
    }
  }

  async branch(ref: WorldRef, opts: { name: string; fromCheckpoint: string }): Promise<BranchInfo> {
    assertName("branch", opts.name);
    if (opts.name === ROOT_FS) throw new LocalStorageError("reserved branch name", "invalid");
    const src = this.ckptDir(ref, opts.fromCheckpoint);
    if (!(await exists(src))) throw new LocalStorageError(`checkpoint ${opts.fromCheckpoint} not found`, "not_found");
    const branchRef: WorldRef = { diskId: ref.diskId, name: ref.name, branch: opts.name };
    const dst = this.fsDir(branchRef);
    if (await exists(dst)) throw new LocalStorageError(`branch ${opts.name} already exists on this disk`, "conflict");
    const staging = `${dst}.staging-${randomBytes(4).toString("hex")}`;
    await snapshotTree(join(src, "data"), join(staging, "data"));
    await fs.mkdir(join(staging, "tmp"), { recursive: true });
    const createdAt = new Date();
    const lineage = { fromCheckpoint: opts.fromCheckpoint, fromBranch: ref.branch, createdAt: createdAt.toISOString() };
    await fs.writeFile(join(staging, "lineage.json"), JSON.stringify(lineage, null, 2));
    await fs.rename(staging, dst);
    return { ref: branchRef, fromCheckpoint: opts.fromCheckpoint, fromBranch: ref.branch, createdAt };
  }

  async listBranches(ref: WorldRef): Promise<BranchInfo[]> {
    const fsRoot = join(this.diskDir(ref.diskId), "fs");
    const out: BranchInfo[] = [];
    for (const name of await fs.readdir(fsRoot)) {
      if (name === ROOT_FS || name.includes(".staging-")) continue;
      const lin = JSON.parse(await fs.readFile(join(fsRoot, name, "lineage.json"), "utf8")) as {
        fromCheckpoint: string;
        fromBranch?: string;
        createdAt: string;
      };
      out.push({
        ref: { diskId: ref.diskId, name: ref.name, branch: name },
        fromCheckpoint: lin.fromCheckpoint,
        fromBranch: lin.fromBranch,
        createdAt: new Date(lin.createdAt),
      });
    }
    return out;
  }

  // ------------------------------------------------------------ integrity
  async hash(ref: WorldRef, key: string): Promise<string> {
    return sha256(await this.read(ref, key));
  }

  async verifyHash(ref: WorldRef, key: string, sha256Hex: string): Promise<boolean> {
    return (await this.hash(ref, key)) === sha256Hex.toLowerCase();
  }
}
