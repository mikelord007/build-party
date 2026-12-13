import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Development: the browser only ever talks to Vite (http://localhost:5173). Vite proxies the API and
// the room WebSocket to the Build Party server, so cookies, CSRF origin checks and the room join are
// same-origin exactly as in production (where the server serves the built app itself).
// BP_SERVER overrides the server address (default http://127.0.0.1:2567, `pnpm dev` sets it).
const server = process.env["BP_SERVER"] ?? "http://127.0.0.1:2567";

// The workspace packages export a `@buildparty/source` condition that points at their TypeScript
// sources, so the client consumes protocol/simulation without a prior build.
export default defineConfig({
  plugins: [react()],
  resolve: {
    conditions: ["@buildparty/source", "module", "browser", "development|production"],
  },
  server: {
    port: Number(process.env["BP_WEB_PORT"] ?? 5173),
    strictPort: true,
    proxy: {
      "/api": { target: server, changeOrigin: false },
      "/rooms": { target: server, ws: true, changeOrigin: false },
    },
  },
  preview: { port: 5191, strictPort: true },
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
    // No manual chunks: the engine (playcanvas) is reached only through lazy imports, so the
    // bundler splits it from Home on its own (a manual chunk also captured the preload helper).
  },
});
