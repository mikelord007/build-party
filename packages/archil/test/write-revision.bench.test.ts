/**
 * Local benchmark of a single-entity edit commit (WorldDisk.writeRevision) on a world with many
 * blobs. Skipped unless BP_BENCH=1; prints timings and storage call counts.
 *   BP_BENCH=1 npx pnpm@10.34.10 --filter @buildparty/archil exec vitest run test/write-revision.bench.test.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalStorageProvider, WorldDisk, type StorageProvider } from "../src/index.js";
import { seedRevision, worldIndex } from "./fixtures/world.js";

function counting(storage: StorageProvider): { calls: string[]; proxy: StorageProvider } {
  const calls: string[] = [];
  const proxy = new Proxy(storage, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { calls, proxy };
}

describe.skipIf(process.env.BP_BENCH !== "1")("writeRevision benchmark (local)", () => {
  it("single-entity edit on a world with 2000 blobs", { timeout: 300_000 }, async () => {
    const base = await mkdtemp(join(tmpdir(), "bp-archil-bench-"));
    try {
      const storage = new LocalStorageProvider({ root: join(base, "disks") });
      const rec = await storage.createDisk("bp-test-bench");
      const seedDisk = new WorldDisk(storage, { diskId: rec.diskId });
      await seedDisk.writeWorldIndex(worldIndex());
      for (let i = 0; i < 2000; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) => seedDisk.putBlob("object", JSON.stringify({ filler: i + j }))));
      const r1 = await seedRevision(seedDisk, "rev_1", 1, null);
      await seedDisk.writeRevision(r1.manifest, r1.operations);
      const out: Record<string, unknown> = {};
      for (const mode of ["full", "incremental", "incremental+knownHashes"] as const) {
        const { calls, proxy } = counting(storage);
        const disk = new WorldDisk(proxy, { diskId: rec.diskId }); // fresh instance: empty presence cache
        const id = `rev_${mode.replace(/[^a-z]/g, "")}`;
        const r2 = await seedRevision(new WorldDisk(storage, { diskId: rec.diskId }), id, 2, "rev_1", id);
        const parentRefs = WorldDisk.manifestRefs(r1.manifest as never).map((r) => r.hash);
        calls.length = 0;
        const t0 = performance.now();
        const opts = mode === "full" ? { verifyDependencies: "full" as const } : mode === "incremental" ? {} : { knownHashes: parentRefs };
        await disk.writeRevision(r2.manifest, r2.operations, opts as never);
        out[mode] = { ms: Math.round(performance.now() - t0), calls: calls.length, byOp: calls.reduce<Record<string, number>>((a, c) => ((a[c] = (a[c] ?? 0) + 1), a), {}) };
      }
      console.log(`[bench] writeRevision ${JSON.stringify(out)}`);
      expect(out).toBeTruthy();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
