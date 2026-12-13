import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { freePortSync } from "./e2e/harness";

// One real Build Party server (scripts/serve.ts: API + rooms + asset gateway + the built app) on an
// ephemeral port with a temp data dir, started by global setup. The env carries the port to workers.
// Build the app first (pnpm --filter @buildparty/web run build); run through pnpm so the pinned Node is used.
if (!process.env["BP_E2E_PORT"]) process.env["BP_E2E_PORT"] = String(freePortSync());
if (!process.env["BP_E2E_DATA"]) process.env["BP_E2E_DATA"] = mkdtempSync(path.join(os.tmpdir(), "bp-e2e-"));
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
    launchOptions: { args },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], baseURL, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, launchOptions: { args } } }],
});
