/** Runs the StorageProvider contract against the LOCAL filesystem implementation (no network). */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorageProvider } from "./local-storage.ts";
import { defineStorageContract } from "./storage.contract.ts";

defineStorageContract("LOCAL filesystem (not Archil)", async () => {
  const root = await mkdtemp(join(tmpdir(), "bp-local-storage-"));
  return {
    provider: new LocalStorageProvider(root),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
});
