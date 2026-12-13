/**
 * Confined file access for the job directory and the read-only world mount.
 *
 *  - Relative paths only, `[A-Za-z0-9._-]` segments, no `.`/`..`, no absolute/drive/backslash forms.
 *  - Every existing component below the root is `lstat`-ed: symlinks (and junctions) are refused,
 *    so nothing can point outside the root; the final realpath must stay inside the root's realpath.
 *  - Reads are size-capped (checked before and after reading); only regular files are read.
 *  - Writes are atomic (temp file in the same directory, fsync, rename).
 * Never spawns anything.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { WorkerError } from "./errors.js";
import { SAFE_REL_PATH_RE } from "./job.js";

export type Sha256 = `sha256:${string}`;

export function sha256(bytes: Uint8Array | string): Sha256 {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function isWithin(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

export function assertSafeRel(rel: string, what = "path"): void {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 256 || !SAFE_REL_PATH_RE.test(rel) || rel.split("/").some((s) => s === "." || s === "..")) {
    throw new WorkerError("pathForbidden", `${what} must be relative with [A-Za-z0-9._-] segments and no '.'/'..': ${JSON.stringify(String(rel).slice(0, 80))}`, {
      hint: "use paths like in/model.glb or out/model.glb",
    });
  }
}

/** Real path of a directory root that must exist, be a directory and not itself be a symlink. */
export async function realRoot(dir: string, what: string): Promise<string> {
  const abs = resolve(dir);
  let st: fs.Stats;
  try {
    st = await fsp.lstat(abs);
  } catch {
    throw new WorkerError(what === "job directory" ? "inputMissing" : "worldUnavailable", `${what} does not exist`);
  }
  if (st.isSymbolicLink()) throw new WorkerError("pathForbidden", `${what} must not be a symlink`);
  if (!st.isDirectory()) throw new WorkerError("pathForbidden", `${what} is not a directory`);
  return fsp.realpath(abs);
}

/**
 * Resolve `rel` under `root` and refuse symlinks on every existing component.
 * `mustExist` false allows missing trailing components (for writes).
 */
export async function confinedPath(root: string, rel: string, mustExist: boolean): Promise<string> {
  assertSafeRel(rel);
  const segs = rel.split("/");
  let cur = root;
  for (let i = 0; i < segs.length; i++) {
    cur = join(cur, segs[i]!);
    let st: fs.Stats;
    try {
      st = await fsp.lstat(cur);
    } catch {
      if (mustExist) throw new WorkerError("inputMissing", `file not found: ${rel}`);
      break;
    }
    if (st.isSymbolicLink()) throw new WorkerError("pathForbidden", `symlinks are not allowed in the job directory or world mount: ${rel}`);
    if (i < segs.length - 1 && !st.isDirectory()) throw new WorkerError("pathForbidden", `${segs.slice(0, i + 1).join("/")} is not a directory`);
  }
  const p = join(root, ...segs);
  if (!isWithin(root, p)) throw new WorkerError("pathForbidden", `path escapes its root: ${rel}`);
  if (mustExist) {
    const real = await fsp.realpath(p);
    if (!isWithin(root, real)) throw new WorkerError("pathForbidden", `path resolves outside its root: ${rel}`);
  }
  return p;
}

/** Read a regular file under `root` with a hard size cap. */
export async function readConfined(root: string, rel: string, maxBytes: number): Promise<Uint8Array> {
  const p = await confinedPath(root, rel, true);
  const st = await fsp.lstat(p);
  if (!st.isFile()) throw new WorkerError("pathForbidden", `${rel} is not a regular file`);
  if (st.size > maxBytes) throw new WorkerError("budgetInputBytes", `${rel} is ${st.size} bytes (limit ${maxBytes})`, { details: { path: rel, bytes: st.size, limit: maxBytes } });
  const fh = await fsp.open(p, fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW));
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.ino !== st.ino || fst.size > maxBytes) throw new WorkerError("pathForbidden", `${rel} changed while being opened`);
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, off);
  } finally {
    await fh.close();
  }
}

export async function existsConfined(root: string, rel: string): Promise<boolean> {
  try {
    const p = await confinedPath(root, rel, true);
    return (await fsp.lstat(p)).isFile();
  } catch {
    return false;
  }
}

const TMP_MARK = ".tmp-";

/** Atomic write: temp file in the same directory, fsync, rename over the target. */
export async function writeAtomic(root: string, rel: string, data: Uint8Array | string): Promise<void> {
  const p = await confinedPath(root, rel, false);
  await mkdirConfined(root, rel.split("/").slice(0, -1).join("/"));
  const tmp = `${p}${TMP_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
  const fh = await fsp.open(tmp, "wx", 0o644);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fsp.rename(tmp, p);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

async function mkdirConfined(root: string, relDir: string): Promise<void> {
  if (!relDir) return;
  const segs = relDir.split("/");
  let cur = root;
  for (const s of segs) {
    cur = join(cur, s);
    try {
      const st = await fsp.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new WorkerError("pathForbidden", `${relDir} is not a plain directory`);
    } catch (e) {
      if (e instanceof WorkerError) throw e;
      await fsp.mkdir(cur);
    }
  }
}

/** All regular files under `root/relDir` (relative paths, sorted). Refuses symlinks. */
export async function listFiles(root: string, relDir: string, maxEntries = 10_000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const abs = join(root, ...rel.split("/"));
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = `${rel}/${e.name}`;
      if (out.length >= maxEntries) throw new WorkerError("budgetFiles", `more than ${maxEntries} files under ${relDir}`);
      if (e.isSymbolicLink()) throw new WorkerError("pathForbidden", `symlink found in the job directory: ${r}`);
      if (e.isDirectory()) await walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  await walk(relDir);
  return out.sort();
}

/** Remove leftover temp files from an interrupted run. */
export async function sweepTemps(root: string, relDir: string): Promise<number> {
  let n = 0;
  for (const f of await listFiles(root, relDir)) {
    if (f.includes(TMP_MARK)) {
      await fsp.rm(join(root, ...f.split("/")), { force: true });
      n++;
    }
  }
  return n;
}

export async function removeConfined(root: string, rel: string): Promise<void> {
  const p = await confinedPath(root, rel, false);
  await fsp.rm(p, { force: true });
}

export function existsSyncSafe(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
