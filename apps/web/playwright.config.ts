import { defineConfig, devices } from "@playwright/test";

// Headless Chromium renders WebGL2 through SwiftShader (software GL), so frames are slow: timeouts are generous.
export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results/artifacts",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:5191",
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    trace: "off",
    launchOptions: { args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--js-flags=--expose-gc"] },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, launchOptions: { args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--js-flags=--expose-gc"] } } }],
  webServer: {
    command: "npx vite preview --port 5191 --strictPort",
    url: "http://localhost:5191",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
