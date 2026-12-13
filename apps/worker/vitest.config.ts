import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@buildparty/source"] },
  ssr: { resolve: { conditions: ["@buildparty/source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 300_000,
    // Tool runs are CPU-heavy (Rapier, rasteriser); keep files in separate workers but bounded.
    maxWorkers: 4,
  },
});
