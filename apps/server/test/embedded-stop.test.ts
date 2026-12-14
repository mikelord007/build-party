/**
 * Stopping an owned embedded PostgreSQL leaves no postgres child behind (an orphaned io_worker was seen
 * surviving its postmaster). Starts its own small cluster in a private temp dir; only processes that
 * this cluster spawned are inspected or killed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { postgresChildrenOf, postmasterPid, startEmbeddedPostgres, stopEmbeddedPostgresAt } from "../src/db/embedded.js";

const baseDir = mkdtempSync(path.join(os.tmpdir(), "bp-server-test-pg-stop-"));
afterAll(async () => {
  await stopEmbeddedPostgresAt(baseDir).catch(() => false);
  rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("embedded postgres stop", () => {
  it("stops the postmaster and every child it had", async () => {
    const pg = await startEmbeddedPostgres({ baseDir, database: "postgres", fast: true });
    expect(pg.owned).toBe(true);
    const pm = postmasterPid(pg.dataDir);
    expect(pm).not.toBeNull();
    const children = postgresChildrenOf(pm!);
    expect(children.length).toBeGreaterThan(0); // checkpointer, background writer, ...
    await pg.stop();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && [pm!, ...children.map((c) => c.pid)].some(alive)) await new Promise((r) => setTimeout(r, 250));
    expect(alive(pm!)).toBe(false);
    expect(children.filter((c) => alive(c.pid)).map((c) => c.pid)).toEqual([]);
    expect(await stopEmbeddedPostgresAt(baseDir)).toBe(true);
  }, 120_000);
});
