import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
import { startEmbeddedPostgres } from "../src/db/embedded.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** Admin URL of the per-run embedded PostgreSQL (database `postgres`). */
    pgAdminUrl: string;
    pgStartupMs: number;
  }
}

/** One real PostgreSQL for the whole test run, in a temp data dir (durability off for speed). */
export default async function setup(project: TestProject) {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "bp-server-test-pg-"));
  const t0 = Date.now();
  const pg = await startEmbeddedPostgres({ baseDir, database: "postgres", fast: true });
  project.provide("pgAdminUrl", pg.url);
  project.provide("pgStartupMs", Date.now() - t0);
  return async () => {
    await pg.stop();
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
}
