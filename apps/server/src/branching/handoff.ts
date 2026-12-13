/**
 * Trusted world handoff for sandboxes that cannot mount the world.
 *
 * Archil sandboxes can only mount a disk's ROOT (there is no branch field on a mount), and forked
 * sandboxes must have no mounts at all. So for a fork world (a storage branch) and for alternatives
 * fan-out, the trusted service reads the pinned revision's immutable files itself — every byte
 * hash-verified — and hands them to the job as `in/world/...` inputs laid out exactly like the
 * world disk. The worker then reads them through its normal `worldRef` path (manifest hash pinned),
 * so a job on a fork reads the FORK's revision, never the parent's root.
 */
import { contentHash, type WorldDisk } from "@buildparty/archil";
import type { Entity, RevisionManifest } from "@buildparty/protocol";

export const HANDOFF_PREFIX = "in/world";
const DEFAULT_MAX_BYTES = 96 * 1024 * 1024;

const hex = (h: string) => h.replace(/^sha256:/, "");

export interface MaterializedWorld {
  /** Job input files: `in/world/<disk layout path>` -> bytes. */
  inputs: Record<string, Uint8Array>;
  files: number;
  bytes: number;
  ms: number;
  manifest: RevisionManifest;
}

/**
 * The files `loadWorldFromMount` reads for `revisionId`: manifest, entity chunks, terrain
 * descriptor, environment, rules, heights and collision meshes (under `terrain/`, where the worker
 * looks them up). Refuses a revision whose manifest does not hash to `manifestHash`.
 */
export async function materializeWorldInputs(disk: WorldDisk, revisionId: string, manifestHash: string, o: { maxBytes?: number } = {}): Promise<MaterializedWorld> {
  const t0 = performance.now();
  const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const inputs: Record<string, Uint8Array> = {};
  let bytes = 0;
  const add = (rel: string, data: Uint8Array) => {
    bytes += data.byteLength;
    if (bytes > max) throw new Error(`world handoff exceeds ${max} bytes`);
    inputs[`${HANDOFF_PREFIX}/${rel}`] = data;
  };
  const manifestKey = `revisions/${revisionId}/manifest.json`;
  const raw = await disk.storage.read(disk.ref, manifestKey, { maxBytes: 8 * 1024 * 1024 });
  if (contentHash(raw) !== manifestHash) throw new Error(`world handoff: ${manifestKey} does not match the pinned manifest hash`);
  const { manifest } = await disk.readRevision(revisionId);
  add(manifestKey, raw);

  const objects = new Set<string>([manifest.terrain.descriptor, manifest.snapshots.environment, manifest.snapshots.rules, ...manifest.snapshots.entities.map((c) => c.hash)]);
  if (manifest.snapshots.meta) objects.add(manifest.snapshots.meta);
  const meshes = new Set<string>();
  await Promise.all(
    [...objects].map(async (h) => {
      const b = await disk.getBlob(h, "object");
      add(`objects/${hex(h)}.json`, b);
      if (manifest.snapshots.entities.some((c) => c.hash === h)) {
        const doc = JSON.parse(Buffer.from(b).toString("utf8")) as { entities?: Entity[] };
        for (const e of doc.entities ?? []) if (e.collision.shape.kind === "meshProxy") meshes.add(e.collision.shape.mesh);
      }
    }),
  );
  add(`terrain/${hex(manifest.terrain.heights)}.bin`, await disk.getBlob(manifest.terrain.heights, "terrain"));
  await Promise.all(
    [...meshes].map(async (h) => {
      const b = await disk.getBlob(h).catch(() => null);
      if (b) add(`terrain/${hex(h)}.bin`, b);
    }),
  );
  return { inputs, files: Object.keys(inputs).length, bytes, ms: Math.round(performance.now() - t0), manifest };
}

/** `worldRef.mount` for materialized inputs of guest job `jobId` (relative locally, absolute in Archil). */
export function handoffMount(mode: "local" | "archil", jobId: string): string {
  return mode === "archil" ? `/work/jobs/${jobId}/${HANDOFF_PREFIX}` : `jobs/${jobId}/${HANDOFF_PREFIX}`;
}
