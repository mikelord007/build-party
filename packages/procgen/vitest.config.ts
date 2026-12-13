import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test against workspace sources so the suite does not depend on build order.
    alias: {
      "@buildparty/protocol": fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
      "@buildparty/simulation": fileURLToPath(new URL("../simulation/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
  },
});
