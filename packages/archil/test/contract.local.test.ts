import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorageProvider } from "../src/index.js";
import { defineStorageContract } from "./storage.contract.js";

defineStorageContract("local (filesystem double, NOT Archil)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bp-archil-contract-"));
  return {
    provider: new LocalStorageProvider({ root: join(dir, ".data", "disks") }),
    prefix: "bp-test-",
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});
