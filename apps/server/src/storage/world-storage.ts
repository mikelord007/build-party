import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Narrow port to world storage. The real implementation comes from `@buildparty/archil` (local adapter
 * and Archil adapter); until it is wired in, the server uses one of the adapters below. Only what the
 * API needs today is declared here – the commit service will extend it (write manifest, read blobs…).
 */
export interface WorldDiskLocator {
  /** Provider that owns the disk; shown to users as provenance (`local`, `archil`, `memory`). */
  provider: string;
  diskId: string;
  region: string | null;
}

export interface WorldStorage {
  readonly provider: string;
  /** Create (idempotently, keyed by world id) the disk that will hold every file of the world. */
  createWorldDisk(input: { worldId: string; ownerId: string }): Promise<WorldDiskLocator>;
  /** Best-effort cleanup when world creation fails after the disk was made. */
  deleteWorldDisk(locator: WorldDiskLocator): Promise<void>;
}

/** In-memory storage for tests. `failNext` makes the next create throw. */
export class InMemoryWorldStorage implements WorldStorage {
  readonly provider = "memory";
  readonly disks = new Map<string, WorldDiskLocator & { ownerId: string }>();
  failNext = false;

  async createWorldDisk(input: { worldId: string; ownerId: string }): Promise<WorldDiskLocator> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("simulated storage failure");
    }
    const existing = this.disks.get(input.worldId);
    if (existing) return { provider: existing.provider, diskId: existing.diskId, region: existing.region };
    const locator = { provider: this.provider, diskId: `mem-${input.worldId}`, region: null };
    this.disks.set(input.worldId, { ...locator, ownerId: input.ownerId });
    return locator;
  }

  async deleteWorldDisk(locator: WorldDiskLocator): Promise<void> {
    for (const [k, v] of this.disks) if (v.diskId === locator.diskId) this.disks.delete(k);
  }
}

/**
 * Development placeholder for `STORAGE_PROVIDER=local`: one directory per world under
 * `<dataDir>/worlds/`. Labelled `local` everywhere. Replace with the `@buildparty/archil` local adapter.
 */
export class LocalDirectoryWorldStorage implements WorldStorage {
  readonly provider = "local";
  constructor(private readonly root: string) {}

  async createWorldDisk(input: { worldId: string }): Promise<WorldDiskLocator> {
    const dir = path.join(this.root, input.worldId);
    await mkdir(dir, { recursive: true });
    return { provider: this.provider, diskId: input.worldId, region: null };
  }

  async deleteWorldDisk(locator: WorldDiskLocator): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(locator.diskId)) return;
    await rm(path.join(this.root, locator.diskId), { recursive: true, force: true });
  }
}
