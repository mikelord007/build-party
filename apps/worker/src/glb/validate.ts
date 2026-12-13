/**
 * Strict GLB validation with typed findings. Builds on @buildparty/procgen `checkGlb` (the same
 * container rules as the AI probe's `validateGlb`: header, chunk order/alignment, embedded buffers
 * only, bufferView/accessor bounds, unsupported required extensions, budgets, node cycles...) and
 * adds what the probe validator had beyond it: embedded image dimension checks (PNG/JPEG headers)
 * and texture budgets, plus a header pre-check that distinguishes truncated files.
 *
 * Nothing in the file is interpreted: names, extras and URIs are data (URIs only in excerpts).
 */
import { checkGlb, type GlbBudgets } from "@buildparty/procgen";
import type { Finding } from "../contracts.js";
import { excerpt } from "../runtime/errors.js";
import { imageInfo } from "./image.js";

export interface StrictBudgets extends GlbBudgets {}

export interface GlbValidation {
  ok: boolean;
  findings: Finding[];
  stats: {
    bytes: number;
    triangles: number;
    vertices: number;
    meshes: number;
    materials: number;
    nodes: number;
    textures: { index: number; mime: string | null; width: number | null; height: number | null }[];
    bounds: { min: [number, number, number]; max: [number, number, number] } | null;
    extensionsUsed: string[];
    extensionsRequired: string[];
  };
}

/** Errors from checkGlb that the optimiser repairs anyway (normals are recomputed, rotations renormalised). */
const REPAIRABLE = [/NORMAL \d+ is not unit length/, /rotation is not a unit quaternion/];

function codeFor(msg: string): string {
  if (/truncated|overruns file|header length/.test(msg)) return "glbTruncated";
  if (/external reference/.test(msg)) return "glbExternalUri";
  if (/out of bounds|exceeds buffer|index \d+ = \d+ >= vertex count|bufferView out of range|accessor missing/.test(msg)) return "glbAccessorOutOfBounds";
  if (/triangles > budget|vertices > budget/.test(msg)) return "budgetTriangles";
  if (/bytes > budget/.test(msg)) return "glbTooLarge";
  if (/images > budget/.test(msg)) return "textureCount";
  if (/extensionsRequired contains unsupported/.test(msg)) return "glbUnsupported";
  if (/bad magic|unsupported GLB version|first chunk is not JSON|missing JSON chunk|does not parse/.test(msg)) return "glbInvalid";
  return "glbInvalid";
}

type Json = Record<string, unknown>;
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

function parseJsonChunk(bytes: Uint8Array): { json: Json | null; bin: Uint8Array | null } {
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 12;
    let json: Json | null = null;
    let bin: Uint8Array | null = null;
    while (off + 8 <= bytes.byteLength) {
      const len = dv.getUint32(off, true);
      const type = dv.getUint32(off + 4, true);
      if (off + 8 + len > bytes.byteLength) break;
      const body = bytes.subarray(off + 8, off + 8 + len);
      if (type === 0x4e4f534a && !json) json = JSON.parse(new TextDecoder().decode(body).replace(/[\s\u0000]+$/, "")) as Json;
      else if (type === 0x004e4942 && !bin) bin = body;
      off += 8 + len;
    }
    return { json, bin };
  } catch {
    return { json: null, bin: null };
  }
}

export function validateGlbStrict(bytes: Uint8Array, budgets: StrictBudgets, opts: { repairable?: boolean } = {}): GlbValidation {
  const findings: Finding[] = [];
  const add = (severity: Finding["severity"], code: string, message: string, where?: string) => {
    if (findings.length < 200) findings.push({ severity, code, message: message.slice(0, 300), ...(where ? { where: where.slice(0, 120) } : {}) });
  };
  const stats: GlbValidation["stats"] = { bytes: bytes.byteLength, triangles: 0, vertices: 0, meshes: 0, materials: 0, nodes: 0, textures: [], bounds: null, extensionsUsed: [], extensionsRequired: [] };

  // Header pre-check: distinguish truncation from other damage.
  if (bytes.byteLength >= 12) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) === 0x46546c67 && dv.getUint32(8, true) > bytes.byteLength) {
      add("error", "glbTruncated", `file is ${bytes.byteLength} bytes but its header declares ${dv.getUint32(8, true)}`);
      return { ok: false, findings, stats };
    }
  }
  if (bytes.byteLength > budgets.maxBytes) {
    add("error", "glbTooLarge", `file is ${bytes.byteLength} bytes > budget ${budgets.maxBytes}`);
    return { ok: false, findings, stats };
  }
  const r = checkGlb(bytes, budgets);
  stats.triangles = r.stats.triangles;
  stats.vertices = r.stats.vertices;
  stats.meshes = r.stats.meshes;
  stats.materials = r.stats.materials;
  stats.nodes = r.stats.nodes;
  stats.bounds = r.stats.bounds ? { min: r.stats.bounds.min as [number, number, number], max: r.stats.bounds.max as [number, number, number] } : null;
  for (const e of r.errors) {
    const repair = opts.repairable && REPAIRABLE.some((re) => re.test(e));
    add(repair ? "warning" : "error", repair ? "glbRepairable" : codeFor(e), e);
  }
  for (const w of r.warnings) add("warning", "glbWarning", w);

  const { json, bin } = parseJsonChunk(bytes);
  if (json) {
    stats.extensionsUsed = (Array.isArray(json["extensionsUsed"]) ? (json["extensionsUsed"] as unknown[]) : []).map((x) => excerpt(x, 64));
    stats.extensionsRequired = (Array.isArray(json["extensionsRequired"]) ? (json["extensionsRequired"] as unknown[]) : []).map((x) => excerpt(x, 64));
    const views = arr(json["bufferViews"]);
    arr(json["images"]).forEach((img, i) => {
      let info = { mime: null as string | null, width: null as number | null, height: null as number | null };
      const bv = typeof img["bufferView"] === "number" ? views[img["bufferView"] as number] : undefined;
      if (bv && bin) {
        const off = typeof bv["byteOffset"] === "number" ? (bv["byteOffset"] as number) : 0;
        const len = typeof bv["byteLength"] === "number" ? (bv["byteLength"] as number) : 0;
        if (off >= 0 && len > 0 && off + len <= bin.byteLength) info = imageInfo(bin.subarray(off, off + len));
      } else if (typeof img["uri"] === "string" && (img["uri"] as string).startsWith("data:")) {
        const uri = img["uri"] as string;
        const comma = uri.indexOf(",");
        if (comma > 0 && uri.slice(0, comma).endsWith(";base64")) info = imageInfo(new Uint8Array(Buffer.from(uri.slice(comma + 1, comma + 1 + 4096), "base64")));
      }
      const declared = typeof img["mimeType"] === "string" ? excerpt(img["mimeType"], 40) : null;
      stats.textures.push({ index: i, mime: info.mime ?? declared, width: info.width, height: info.height });
      if (info.width === null || info.height === null) add("warning", "textureUnknown", `images[${i}] is not a PNG/JPEG with a readable size`, `images[${i}]`);
      else if (Math.max(info.width, info.height) > budgets.maxTextureDimension) {
        add("error", "textureTooLarge", `images[${i}] is ${info.width}x${info.height} > ${budgets.maxTextureDimension}`, `images[${i}]`);
      }
      if (info.mime && declared && info.mime !== declared) add("warning", "textureMimeMismatch", `images[${i}] declares ${declared} but is ${info.mime}`, `images[${i}]`);
    });
    // Sparse accessors and non-triangle modes are not read by the optimiser.
    arr(json["accessors"]).forEach((a, i) => {
      if (a["sparse"] !== undefined) add("error", "glbUnsupported", `accessors[${i}] is sparse (not supported)`, `accessors[${i}]`);
    });
  }
  const ok = !findings.some((f) => f.severity === "error");
  return { ok, findings, stats };
}

/** Pick the most specific worker error code for a failed validation. */
export function primaryGlbError(v: GlbValidation): { code: string; message: string } {
  const errs = v.findings.filter((f) => f.severity === "error");
  const order = ["glbTruncated", "glbExternalUri", "glbAccessorOutOfBounds", "glbTooLarge", "textureTooLarge", "glbUnsupported", "budgetTriangles", "glbInvalid"];
  for (const c of order) {
    const f = errs.find((e) => e.code === c);
    if (f) return { code: c, message: f.message };
  }
  return { code: errs[0]?.code === "textureCount" ? "glbUnsupported" : "glbInvalid", message: errs[0]?.message ?? "invalid GLB" };
}
