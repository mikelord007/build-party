import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { freePortSync } from "./e2e/harness";

// One real Build Party server (scripts/serve.ts: API + rooms + asset gateway + the built app) on an
// ephemeral port with a temp data dir, started by global setup. The env carries the port to workers.
// Build the app first (pnpm --filter @buildparty/web run build); run through pnpm so the pinned Node is used.
if (!process.env["BP_E2E_PORT"]) process.env["BP_E2E_PORT"] = String(freePortSync());
if (!process.env["BP_E2E_DATA"]) {
  // Created here (in the runner process; workers inherit the env var and never get here), so deleted
  // here once the run is over: the exit hook runs after global teardown has stopped the server and its
  // PostgreSQL. BP_E2E_KEEP_DATA=1 keeps it (server.log lives there). A dir passed in is never deleted.
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bp-e2e-"));
  process.env["BP_E2E_DATA"] = dataDir;
  if (process.env["BP_E2E_KEEP_DATA"] !== "1") {
    process.once("exit", () => {
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* still locked: the stale temp sweep removes it later */
      }
    });
  }
}
const baseURL = `http://127.0.0.1:${process.env["BP_E2E_PORT"]}`;

// Several pages render at once in the multi-browser tests: keep background pages from being throttled.
const args = ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--js-flags=--expose-gc", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"];

// Headless Chromium renders WebGL2 through SwiftShader (software GL), so frames are slow: timeouts are generous.
export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results/artifacts",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    trace: "off",
    launchOptions: { args, headless: true },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], baseURL, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, launchOptions: { args, headless: true } } }],
});
