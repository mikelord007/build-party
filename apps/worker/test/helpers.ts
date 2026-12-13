import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type MeshData, assembleGlb, parseGlb, writeGlb } from "@buildparty/procgen";
import type { TerrainDescriptor, TerrainEditRecord } from "@buildparty/protocol";
import { afterAll } from "vitest";
import type { JobInputInit, WorkerJobOutput } from "../src/runtime/job.js";
import { type RunOptions, runJob } from "../src/runtime/runner.js";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

export function tempRoot(tag = "w"): string {
  const d = mkdtempSync(join(tmpdir(), `bp-worker-${tag}-`));
  roots.push(d);
  return d;
}

export async function makeJob(input: Partial<JobInputInit> & { tool: string; args: unknown }, files: Record<string, Uint8Array | string> = {}, dir?: string): Promise<string> {
  const jobDir = dir ?? join(tempRoot("job"), "job");
  await mkdir(jobDir, { recursive: true });
  const full = { schemaVersion: 1, jobId: "job_test", toolVersion: 1, seed: 1, ...input };
  await writeFile(join(jobDir, "job-input.json"), JSON.stringify(full));
  for (const [rel, data] of Object.entries(files)) {
    const p = join(jobDir, ...rel.split("/"));
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  return jobDir;
}

export interface Ran {
  exitCode: number;
  output: WorkerJobOutput | null;
  lines: Record<string, unknown>[];
  jobDir: string;
}

export async function run(jobDir: string, opts: RunOptions = {}): Promise<Ran> {
  const lines: Record<string, unknown>[] = [];
  const out = await runJob(jobDir, { runnerPath: null, sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>), ...opts });
  return { exitCode: out.exitCode, output: out.output, lines, jobDir };
}

export async function runTool(tool: string, args: unknown, extra: Partial<JobInputInit> = {}, files: Record<string, Uint8Array | string> = {}): Promise<Ran> {
  return run(await makeJob({ tool, args, ...extra }, files));
}

export function result<T = Record<string, any>>(r: Ran): T {
  if (r.exitCode !== 0) throw new Error(`job failed (${r.exitCode}): ${JSON.stringify(r.output?.error)}`);
  return r.output!.result as T;
}

export const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** Every file under a directory (relative posix path -> sha256), skipping job-output / state. */
export function treeHashes(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) treeHashes(p, base, out);
    else out[p.slice(base.length + 1).replaceAll("\\", "/")] = sha(readFileSync(p));
  }
  return out;
}

export function flatTerrain(size = 96, resolution = 49): TerrainDescriptor {
  return { schemaVersion: 1, sizeMetres: size, resolution, seed: 1, generator: { kind: "flat", version: 1, params: {} }, baked: null, seaLevel: -20 };
}

export function islandTerrain(size = 256, resolution = 129, seed = 3): TerrainDescriptor {
  return { schemaVersion: 1, sizeMetres: size, resolution, seed, generator: { kind: "island", version: 1, params: {} }, baked: null, seaLevel: 0 };
}

export function editRecord(seq: number, edit: TerrainEditRecord["edit"]): TerrainEditRecord {
  return { editId: `edit_${seq}`, seq, revision: 1, operationId: `op_${seq}`, author: { userId: "usr_test", via: "agent" }, edit };
}

/** Flat-shaded UV sphere as MeshData (non-indexed faces). */
export function sphereMesh(radius: number, seg: number, rings: number, centre: [number, number, number] = [0, 0, 0]): MeshData {
  const pos: number[] = [];
  const P = (i: number, j: number) => {
    const th = (j / rings) * Math.PI, ph = (i / seg) * Math.PI * 2;
    return [centre[0] + radius * Math.sin(th) * Math.cos(ph), centre[1] + radius * Math.cos(th), centre[2] + radius * Math.sin(th) * Math.sin(ph)];
  };
  for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
    const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    if (j !== 0) pos.push(...a, ...c, ...b);
    if (j !== rings - 1) pos.push(...a, ...d, ...c);
  }
  const positions = new Float32Array(pos);
  const n = positions.length / 3;
  const normals = new Float32Array(n * 3);
  for (let t = 0; t < n / 3; t++) {
    const o = t * 9;
    const e1 = [positions[o + 3]! - positions[o]!, positions[o + 4]! - positions[o + 1]!, positions[o + 5]! - positions[o + 2]!];
    const e2 = [positions[o + 6]! - positions[o]!, positions[o + 7]! - positions[o + 1]!, positions[o + 8]! - positions[o + 2]!];
    const nx = e1[1]! * e2[2]! - e1[2]! * e2[1]!, ny = e1[2]! * e2[0]! - e1[0]! * e2[2]!, nz = e1[0]! * e2[1]! - e1[1]! * e2[0]!;
    const l = Math.hypot(nx, ny, nz) || 1;
    for (let k = 0; k < 3; k++) normals.set([nx / l, ny / l, nz / l], o + k * 3);
  }
  const colours = new Uint8Array(n * 4).fill(255);
  const indices = new Uint32Array(n).map((_, i) => i);
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k]!, positions[i * 3 + k]!);
    max[k] = Math.max(max[k]!, positions[i * 3 + k]!);
  }
  return { positions, normals, colours, indices, groups: [{ material: "m", vertexStart: 0, vertexCount: n, indexStart: 0, indexCount: n }], materials: { m: { slot: "baseColour", colour: "#C04040", roughness: 0.8, metalness: 0 } }, bounds: { min, max } };
}

/** A messy model: centimetre units, pivot far off-centre, ~9k triangles. */
export function messyGlb(): Uint8Array {
  return writeGlb({ roots: [{ name: "blob", mesh: sphereMesh(150, 80, 60, [800, 300, -400]) }] });
}

export function smallGlb(): Uint8Array {
  return writeGlb({ roots: [{ name: "ball", mesh: sphereMesh(0.5, 12, 8, [0, 0.5, 0]) }] });
}

/** Rewrite a GLB's JSON (and keep its BIN). */
export function patchGlb(glb: Uint8Array, patch: (json: Record<string, any>) => void): Uint8Array {
  const p = parseGlb(glb);
  const json = JSON.parse(JSON.stringify(p.json)) as Record<string, any>;
  patch(json);
  return assembleGlb(json, p.bin ?? undefined);
}
