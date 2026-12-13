/**
 * Memoised terrain generation shared by the renderer and the sandbox walker, so the heightfield
 * is generated once per (descriptor, edit list). Keyed by descriptor JSON + edit ids.
 */
import type { TerrainDescriptor, TerrainEditRecord } from "@buildparty/protocol";
import { type GeneratedTerrain, buildTerrain } from "@buildparty/simulation";

const cache = new Map<string, GeneratedTerrain>();
const MAX = 4;

export function terrainKey(descriptor: TerrainDescriptor, edits: readonly TerrainEditRecord[]): string {
  return `${JSON.stringify(descriptor)}|${edits.map((e) => `${e.editId}:${e.seq}`).join(",")}`;
}

export function getTerrain(descriptor: TerrainDescriptor, edits: readonly TerrainEditRecord[] = []): GeneratedTerrain {
  const key = terrainKey(descriptor, edits);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const t = buildTerrain(descriptor, edits);
  cache.set(key, t);
  while (cache.size > MAX) cache.delete(cache.keys().next().value as string);
  return t;
}
