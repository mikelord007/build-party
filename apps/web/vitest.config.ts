import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@buildparty/source"] },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
  },
});
