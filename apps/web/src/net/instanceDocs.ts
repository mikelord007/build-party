/**
 * Instance documents -> engine InstanceBatches (networked worlds).
 *
 * An instancing entity (scenery species batch or scatter batch) links its instance document through
 * `assets.instancing.instances`: `{ items: [[x, y, z, yawDeg, scale, (r, g, b)]...], radius, height,
 * shadows?, cullDistance? }`. The batch entity itself draws nothing; InstanceView draws one matrix
 * per item with the entity's model as the prototype.
 */
import type { Entity } from "@buildparty/protocol";
import type { InstanceBatch } from "../engine/sources";

interface InstanceDocLike {
  items?: unknown;
  radius?: unknown;
  height?: unknown;
  shadows?: unknown;
  cullDistance?: unknown;
}

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Column-major world matrices (yaw about +Y, uniform scale) and float tints of an instance doc. */
export function instanceBatchFromDoc(e: Pick<Entity, "id" | "type" | "name" | "assets" | "material" | "tags" | "transform">, raw: unknown): InstanceBatch | null {
  const doc = (raw ?? {}) as InstanceDocLike;
  const items = Array.isArray(doc.items) ? (doc.items as unknown[]).filter((i): i is number[] => Array.isArray(i) && i.length >= 5 && i.slice(0, 5).every((v) => typeof v === "number" && Number.isFinite(v))) : [];
  const n = items.length;
  const matrices = new Float32Array(n * 16);
  const tintsF = new Float32Array(n * 3);
  let tinted = false;
  // Batch entities sit at the origin; honour a translation anyway (older scatter roots may not).
  const [ox, oy, oz] = e.transform.position;
  for (let i = 0; i < n; i++) {
    const [x, y, z, yawDeg, s] = items[i]!;
    const a = ((yawDeg as number) * Math.PI) / 180;
    const c = Math.cos(a) * (s as number);
    const sn = Math.sin(a) * (s as number);
    const o = i * 16;
    matrices[o] = c;
    matrices[o + 2] = -sn;
    matrices[o + 5] = s as number;
    matrices[o + 8] = sn;
    matrices[o + 10] = c;
    matrices[o + 12] = (x as number) + ox;
    matrices[o + 13] = (y as number) + oy;
    matrices[o + 14] = (z as number) + oz;
    matrices[o + 15] = 1;
    for (let k = 0; k < 3; k++) {
      const t = num(items[i]![5 + k], 1);
      tintsF[i * 3 + k] = Math.min(2, Math.max(0, t));
      if (t !== 1) tinted = true;
    }
  }
  const r = Math.max(0.1, num(doc.radius, 1));
  const h = Math.max(0.1, num(doc.height, 2));
  const decor = e.tags.includes("decor");
  const cull = typeof doc.cullDistance === "number" && doc.cullDistance > 0 ? doc.cullDistance : null;
  return {
    batchId: e.id,
    entityId: e.id,
    entityType: e.type,
    assets: e.assets,
    material: e.material,
    bounds: { min: [-r, 0, -r], max: [r, h, r] },
    matrices,
    ...(tinted ? { tintsF } : {}),
    castShadows: typeof doc.shadows === "boolean" ? doc.shadows : true,
    name: e.name.replace(/\s*\(\d+\)$/, ""),
    pickable: !e.tags.includes("noPick"),
    cullDistance: cull,
    // Small culled species: fine tiles so distance culling bites; big ones: coarse tiles, few draws.
    tileSize: decor ? (cull !== null ? 64 : 128) : 96,
  };
}
