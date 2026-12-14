/**
 * Cover pictures (publish covers, named-save pictures, alternative thumbnails): the pure framing
 * maths and the image encoding. The render itself lives in `WorldView.captureCover` (worldView.ts),
 * which renders one frame from the pose computed here and restores the live camera in the same task.
 *
 * Framing: a three-quarter view (default 32 degrees above the horizon) looking at the centre of a
 * box, pulled back so that the visible half-size at the target is `fit` times the box's bounding
 * radius in the tighter of the two field-of-view axes (`fit` 1.6 leaves the thing filling ~60% of
 * the picture; 1.15 is a tight cover).
 */
import type { Heightfield } from "@buildparty/simulation";
import type { Vec3 } from "./sources";

export interface Box3 {
  min: readonly number[];
  max: readonly number[];
}

export interface CoverFramingOptions {
  /** Vertical field of view in degrees. */
  fovDeg: number;
  /** Width / height of the picture. */
  aspect: number;
  /** Degrees above the horizon (default 32). */
  elevationDeg?: number;
  /** Degrees clockwise from north (+Z) towards +X: where the camera stands, seen from the target. */
  azimuthDeg?: number;
  /** Visible half-size at the target as a multiple of the bounding radius (default 1.2). */
  fit?: number;
  /** Smallest radius framed, in metres (a lone hut still shows its surroundings). Default 4. */
  minRadius?: number;
  /** Largest radius framed, in metres. Default: unlimited. */
  maxRadius?: number;
}

export interface CoverPose {
  position: Vec3;
  target: Vec3;
  /** Camera to target, metres. */
  distance: number;
  /** The radius actually framed (after min / max). */
  radius: number;
}

export const COVER_SIZE = { width: 960, height: 600 } as const;
/** The server's thumbnail limit (decoded bytes). */
export const COVER_MAX_BYTES = 256 * 1024;

const DEG = Math.PI / 180;

export function boxCentre(b: Box3): Vec3 {
  return [((b.min[0] ?? 0) + (b.max[0] ?? 0)) / 2, ((b.min[1] ?? 0) + (b.max[1] ?? 0)) / 2, ((b.min[2] ?? 0) + (b.max[2] ?? 0)) / 2];
}

export function boxRadius(b: Box3): number {
  return Math.hypot((b.max[0] ?? 0) - (b.min[0] ?? 0), (b.max[1] ?? 0) - (b.min[1] ?? 0), (b.max[2] ?? 0) - (b.min[2] ?? 0)) / 2;
}

export function unionBoxes(boxes: readonly Box3[]): Box3 | null {
  let out: { min: number[]; max: number[] } | null = null;
  for (const b of boxes) {
    if (![...b.min, ...b.max].every(Number.isFinite)) continue;
    if (!out) out = { min: [b.min[0]!, b.min[1]!, b.min[2]!], max: [b.max[0]!, b.max[1]!, b.max[2]!] };
    else
      for (let i = 0; i < 3; i++) {
        out.min[i] = Math.min(out.min[i]!, b.min[i]!);
        out.max[i] = Math.max(out.max[i]!, b.max[i]!);
      }
  }
  return out;
}

/** Unit vector from the target towards the camera. */
export function viewDirection(elevationDeg: number, azimuthDeg: number): Vec3 {
  const el = elevationDeg * DEG, az = azimuthDeg * DEG;
  return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
}

/** Distance at which a sphere of `radius` shows `fit` times its radius as the half-size of the tighter axis. */
export function framingDistance(radius: number, fovDeg: number, aspect: number, fit: number): number {
  const vHalf = (fovDeg / 2) * DEG;
  const hHalf = Math.atan(Math.tan(vHalf) * Math.max(0.05, aspect));
  const half = Math.min(vHalf, hHalf);
  // Never closer than the sphere itself (fit < 1 would put the camera inside it).
  return Math.max(radius * 1.05, (radius * fit) / Math.tan(half));
}

export function coverPose(box: Box3, o: CoverFramingOptions): CoverPose {
  const target = boxCentre(box);
  const radius = Math.min(o.maxRadius ?? Infinity, Math.max(o.minRadius ?? 4, boxRadius(box)));
  const distance = framingDistance(radius, o.fovDeg, o.aspect, o.fit ?? 1.2);
  const d = viewDirection(o.elevationDeg ?? 32, o.azimuthDeg ?? 45);
  return { position: [target[0] + d[0] * distance, target[1] + d[1] * distance, target[2] + d[2] * distance], target, distance, radius };
}

/**
 * Bounds of the land above sea level (the island), sampled on a coarse grid; null when the whole
 * heightfield is under water.
 */
export function landBounds(hf: Pick<Heightfield, "size" | "resolution" | "heights" | "seaLevel">, step = 4): Box3 | null {
  const n = hf.resolution;
  const cell = hf.size / (n - 1);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y1 = -Infinity;
  for (let j = 0; j < n; j += step) {
    for (let i = 0; i < n; i += step) {
      const h = hf.heights[j * n + i]!;
      if (h <= hf.seaLevel) continue;
      const x = -hf.size / 2 + i * cell, z = -hf.size / 2 + j * cell;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      z0 = Math.min(z0, z);
      z1 = Math.max(z1, z);
      y1 = Math.max(y1, h);
    }
  }
  if (!Number.isFinite(x0)) return null;
  return { min: [x0, hf.seaLevel, z0], max: [x1, y1, z1] };
}

/** The camera height a pose needs to stay `clearance` metres above the ground under it. */
export function liftAboveGround(pose: CoverPose, groundY: number, clearance = 4): CoverPose {
  if (pose.position[1] >= groundY + clearance) return pose;
  return { ...pose, position: [pose.position[0], groundY + clearance, pose.position[2]] };
}

// ------------------------------------------------------------------------------------ encoding

export interface EncodedImage {
  blob: Blob;
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), type, quality);
    } catch {
      resolve(null);
    }
  });
}

function downscale(src: HTMLCanvasElement, w: number, h: number): HTMLCanvasElement | null {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");
  if (!g) return null;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, w, h);
  return c;
}

/**
 * WebP when the browser can encode it (falls back to PNG), under `maxBytes`: lower WebP quality
 * first, then a smaller PNG. Null when nothing fits or the canvas can't be encoded.
 */
export async function encodeForUpload(canvas: HTMLCanvasElement, maxBytes: number = COVER_MAX_BYTES): Promise<EncodedImage | null> {
  for (const q of [0.88, 0.76, 0.62]) {
    const b = await toBlob(canvas, "image/webp", q);
    if (!b) break;
    if (b.type !== "image/webp") break; // this browser can't encode WebP (it hands back PNG)
    if (b.size > 0 && b.size <= maxBytes) return { blob: b, mime: "image/webp", width: canvas.width, height: canvas.height };
  }
  let c: HTMLCanvasElement | null = canvas;
  for (let k = 0; k < 3 && c; k++) {
    const b = await toBlob(c, "image/png");
    if (b && b.size > 0 && b.size <= maxBytes) return { blob: b, mime: "image/png", width: c.width, height: c.height };
    c = downscale(c, Math.round(c.width * 0.75), Math.round(c.height * 0.75));
  }
  return null;
}

/** Base64 (no `data:` prefix) of a blob, for the JSON thumbnail upload. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}
