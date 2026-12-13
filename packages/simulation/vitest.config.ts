import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test against protocol sources so the suite does not depend on build order.
    alias: {
      "@buildparty/protocol": fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Every test asserts on simulated ticks / state, never on wall-clock time. The (default 5 s)
    // per-test timeout is only a hang guard; heavy physics scenarios (determinism, bench, island
    // walk, kart laps) blew through it when the machine was busy (e.g. the server suite running
    // alongside), so it is generous here. The benchmark only enforces its timing budget with
    // BP_BENCH_STRICT=1.
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
