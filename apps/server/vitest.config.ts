import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@buildparty/source"] },
  ssr: { resolve: { conditions: ["@buildparty/source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    globalSetup: ["test/global-setup.ts"],
    // Files run real rooms (30 Hz ticks, Rapier, worker jobs) against wall-clock waits. With one fork
    // per core they starve each other (and anything else on the machine) into timeouts, so cap file
    // parallelism; BP_TEST_WORKERS overrides. This changes scheduling only, never what a test asserts.
    maxWorkers: Number(process.env.BP_TEST_WORKERS ?? 2),
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
