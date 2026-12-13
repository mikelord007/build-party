/**
 * Filesystem helpers for the LOCAL providers: confinement of every path to a root (resolve + prefix
 * check + realpath check against symlink escapes), durable atomic writes, tree snapshots.
 */
import { randomBytes } from "node:crypto";
import { constants as fsc, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AlreadyExistsError, ForbiddenError, InvalidError, NotFoundError, QuotaExceededError, StorageError, TransientError, errorMessage } from "../core/errors.js";
import { normalizeKey } from "../core/paths.js";

export function isWithin(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

/** Map a validated key under `root` (string path math only). */
export function keyPath(root: string, key: string): string {
  const p = resolve(root, ...normalizeKey(key).split("/"));
  if (!isWithin(root, p) || p === resolve(root)) throw new InvalidError(`key escapes its root: ${JSON.stringify(key)}`);
  return p;
}

/**
 * Symlink-escape check: the deepest existing ancestor of `p` (or `p` itself) must resolve, through
 * realpath, to a location inside realpath(root). Also refuses when `p` itself is a symlink.
 */
export async function assertConfined(root: string, p: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  let cur = p;
  for (;;) {
    try {
      const st = await fs.lstat(cur);
      if (cur === p && st.isSymbolicLink()) throw new ForbiddenError("refusing to follow a symbolic link");
      const real = await fs.realpath(cur);
      if (!isWithin(realRoot, real)) throw new ForbiddenError("path escapes its root through a link");
      return;
    } catch (e) {
      if (e instanceof StorageError) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
      const parent = dirname(cur);
      if (parent === cur || !isWithin(root, parent)) return;
      cur = parent;
    }
  }
}

export function mapFsError(e: unknown, what: string): StorageError {
  if (e instanceof StorageError) return e;
  const code = (e as NodeJS.ErrnoException).code;
  const msg = `${what}: ${errorMessage(e)}`;
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
      return new NotFoundError(`${what}: not found`, { provider: "local", providerCode: code, cause: e });
    case "EEXIST":
      return new AlreadyExistsError(`${what}: already exists`, { provider: "local", providerCode: code, cause: e });
    case "ENOSPC":
    case "EDQUOT":
      return new QuotaExceededError(msg, { provider: "local", providerCode: code, cause: e });
    case "EBUSY":
    case "EAGAIN":
    case "EMFILE":
    case "ENFILE":
      return new TransientError(msg, { provider: "local", providerCode: code, cause: e });
    case "EACCES":
    case "EPERM":
      return new ForbiddenError(msg, { provider: "local", providerCode: code, cause: e });
    default:
      return new StorageError("Internal", msg, { provider: "local", ...(code ? { providerCode: code } : {}), cause: e });
  }
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p, fsc.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** fsync a directory where the OS allows it (POSIX yes; Windows cannot open directories). */
export async function fsyncDir(dir: string): Promise<boolean> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(dir, "r");
    await fh.sync();
    return true;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Write bytes to a fresh temp file in `tmpDir` and fsync it. Returns the temp path. */
export async function writeTemp(tmpDir: string, bytes: Uint8Array): Promise<string> {
  await fs.mkdir(tmpDir, { recursive: true });
  const tmp = join(tmpDir, `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}.part`);
  const fh = await fs.open(tmp, "wx");
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  return tmp;
}

/**
 * Atomic durable replace: temp + fsync + rename + directory fsync. With `ifAbsent`, the temp file is
 * hard-linked into place instead (fails with EEXIST if the target exists: race-free create-only).
 */
export async function atomicWrite(tmpDir: string, target: string, bytes: Uint8Array, ifAbsent = false): Promise<void> {
  await fs.mkdir(dirname(target), { recursive: true });
  const tmp = await writeTemp(tmpDir, bytes);
  try {
    if (ifAbsent) {
      await retryBusy(() => fs.link(tmp, target));
      await fs.rm(tmp, { force: true });
    } else {
      await retryBusy(() => fs.rename(tmp, target));
    }
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    const code = (e as NodeJS.ErrnoException).code;
    // Windows: another process (AV scanner, shell thumbnail/preview handlers for .glb etc.) holds the
    // target without FILE_SHARE_DELETE. That is temporary, not a permission problem.
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY") && !ifAbsent) {
      throw new TransientError(`replace of ${target.split(/[\\/]/).pop()} blocked by another process holding the file`, { provider: "local", providerCode: code, cause: e });
    }
    throw e;
  }
  await fsyncDir(dirname(target));
}

/** Windows: renames can transiently fail with EPERM/EBUSY while another handle (AV, indexer) is open. */
async function retryBusy<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Up to ~5 s total: Defender/indexer can hold a freshly written file briefly.
      if (i < 14 && process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        await new Promise((r) => setTimeout(r, Math.min(25 * 2 ** i, 1000)));
        continue;
      }
      throw e;
    }
  }
}

/** Recursively list regular files under `dir` as posix relative paths. Symlinks are skipped. */
export async function walkFiles(dir: string, base = ""): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: string[] = [];
  for (const ent of entries) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...(await walkFiles(join(dir, ent.name), rel)));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

/**
 * Snapshot every regular file of `src` into `dst` (hard link, or copy when linking fails). Safe
 * only because every write in the local provider replaces directory entries by rename and never
 * modifies a file in place, so a linked inode is never mutated.
 */
export async function snapshotTree(src: string, dst: string): Promise<{ files: string[]; mode: "hardlink" | "copy" | "mixed" }> {
  const files = await walkFiles(src);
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
  return { files, mode: copies === 0 ? "hardlink" : links === 0 ? "copy" : "mixed" };
}
