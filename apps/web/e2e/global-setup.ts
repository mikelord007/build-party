import path from "node:path";
import { startTestServer } from "./harness";

/** Start the shared server; the returned function is Playwright's teardown. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = Number(process.env["BP_E2E_PORT"]);
  const dataDir = process.env["BP_E2E_DATA"]!;
  const server = await startTestServer({ port, dataDir, logFile: path.join(dataDir, "server.log") });
  process.env["BP_E2E_URL"] = server.url;
  return () => server.stop();
}
