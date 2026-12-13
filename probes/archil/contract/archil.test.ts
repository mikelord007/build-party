/**
 * Runs the SAME StorageProvider contract against real Archil.
 *
 * Skipped unless ARCHIL_API_KEY, ARCHIL_REGION and ARCHIL_CONTRACT_LIVE=1 are
 * set (it creates a disk and, for checkpoints, a sandbox — real cost).
 *   ARCHIL_CONTRACT_LIVE=1 npm run test:contract
 */
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import type { Sandbox } from "disk";
import { createCheckpointViaSandboxCli } from "../lib/archil-cli.ts";
import { Recorder } from "../lib/report.ts";
import { ArchilStorageProvider } from "./archil-storage.ts";
import { defineStorageContract } from "./storage.contract.ts";

const apiKey = process.env.ARCHIL_API_KEY;
const region = process.env.ARCHIL_REGION;
const live = process.env.ARCHIL_CONTRACT_LIVE === "1";

if (!apiKey || !region || !live) {
  describe("StorageProvider contract: Archil (live)", () => {
    it("is skipped without ARCHIL_API_KEY + ARCHIL_REGION + ARCHIL_CONTRACT_LIVE=1", (t) => t.skip("no live Archil credentials"));
  });
} else {
  const runId = randomBytes(3).toString("hex");
  const rec = new Recorder(runId, { purpose: "contract" });
  let tool: Sandbox | undefined;
  let provider: ArchilStorageProvider;

  defineStorageContract(
    `Archil ${region}`,
    async () => {
      provider = new ArchilStorageProvider({
        apiKey,
        region,
        atomicMode: "exec-rename",
        checkpointer: async (disk, name, branch) => {
          tool ??= await provider.client.sandboxes.create({
            name: `bp-contract-tool-${runId}`,
            baseImage: "node:24-bookworm",
            maxTtlSeconds: 3600,
            onTimeout: "delete",
            labels: { "buildparty-contract": runId },
          });
          await createCheckpointViaSandboxCli({ rec, step: "contract", sandbox: tool, disk, region, checkpointName: name, branch, runId });
        },
      });
      return {
        provider,
        cleanup: async () => {
          if (tool) {
            await tool.stop().catch(() => undefined);
            await tool.delete().catch(() => undefined);
          }
        },
      };
    },
    { timeoutMs: 180_000 },
  );
}
