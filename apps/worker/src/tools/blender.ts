/**
 * Optional headless Blender pass (decimation). Blender is found by scanning PATH (no shell), run
 * with an argv list via execFile, a timeout and a minimal environment. The script ships in
 * `apps/worker/blender/decimate.py` and is embedded into the bundle at build time.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerError } from "../runtime/errors.js";

declare const __BP_BLENDER_SCRIPT__: string | undefined;

export interface BlenderInfo {
  path: string;
  version: string;
}

let cached: BlenderInfo | null | undefined;

function onPath(name: string): string | null {
  const exts = process.platform === "win32" ? [".exe", ".com"] : [""];
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try {
        if (statSync(p).isFile()) {
          if (process.platform !== "win32") accessSync(p, constants.X_OK);
          return p;
        }
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

function run(file: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, shell: false, windowsHide: true, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...(process.env["SYSTEMROOT"] ? { SYSTEMROOT: process.env["SYSTEMROOT"] } : {}) } }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Detect `blender` on PATH (cached). `BP_WORKER_NO_BLENDER=1` disables detection. */
export async function detectBlender(): Promise<BlenderInfo | null> {
  if (cached !== undefined) return cached;
  if (process.env["BP_WORKER_NO_BLENDER"] === "1") return (cached = null);
  const p = onPath("blender");
  if (!p) return (cached = null);
  const r = await run(p, ["--version"], 20_000);
  const m = /Blender\s+(\d+\.\d+(?:\.\d+)?)/.exec(r.stdout);
  cached = r.code === 0 && m ? { path: p, version: `Blender ${m[1]}` } : null;
  return cached;
}

export function blenderScript(): string {
  if (typeof __BP_BLENDER_SCRIPT__ === "string") return __BP_BLENDER_SCRIPT__;
  // Unbundled (dist/ or src/): ../../blender/decimate.py relative to this module.
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(here, "..", "..", "blender", "decimate.py"), join(here, "..", "blender", "decimate.py")]) if (existsSync(p)) return readFileSync(p, "utf8");
  throw new WorkerError("blenderFailed", "blender/decimate.py is not available");
}

/** Run the decimation script: in.glb -> out.glb at `ratio`. */
export async function blenderDecimate(b: BlenderInfo, scriptPath: string, inPath: string, outPath: string, ratio: number, timeoutMs: number): Promise<void> {
  const r = await run(b.path, ["-b", "--factory-startup", "--python-exit-code", "3", "--python", scriptPath, "--", inPath, outPath, ratio.toFixed(6)], timeoutMs);
  if (r.code !== 0 || !existsSync(outPath)) {
    throw new WorkerError("blenderFailed", `blender decimation failed (exit ${String(r.code)})`, { details: { stderr: r.stderr.slice(-400) } });
  }
}
