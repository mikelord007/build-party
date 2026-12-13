import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The workspace packages export a `@buildparty/source` condition that points at their TypeScript
// sources, so the client consumes protocol/simulation without a prior build.
export default defineConfig({
  plugins: [react()],
  resolve: {
    conditions: ["@buildparty/source", "module", "browser", "development|production"],
  },
  server: { port: 5190, strictPort: true },
  preview: { port: 5191, strictPort: true },
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
    // No manual chunks: the engine (playcanvas) is reached only through lazy imports, so the
    // bundler splits it from Home on its own (a manual chunk also captured the preload helper).
  },
});
