import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@buildparty/source"] },
  ssr: { resolve: { conditions: ["@buildparty/source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    globalSetup: ["test/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
