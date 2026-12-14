/**
 * Stale temp-cluster sweep (leak protection for embedded PostgreSQL). Uses fake cluster dirs in a
 * private temp root: no PostgreSQL is started, and the real %TEMP% is never touched.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sweepStaleTempClusters } from "../src/db/embedded.js";

const root = mkdtempSync(path.join(os.tmpdir(), "sweep-root-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A dead pid: a child that already exited. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  await new Promise((r) => c.once("exit", r));
  return c.pid!;
}

function fakeCluster(name: string, o: { nested?: boolean; postmaster?: number | null; owner?: number | null; old?: boolean }) {
  const dir = path.join(root, name);
  const base = o.nested ? path.join(dir, "postgres") : dir;
  mkdirSync(path.join(base, "data"), { recursive: true });
  writeFileSync(path.join(base, "data", "PG_VERSION"), "18\n");
  if (o.postmaster != null) writeFileSync(path.join(base, "data", "postmaster.pid"), `${o.postmaster}\n${path.join(base, "data")}\n0\n5432\n`);
  if (o.owner != null) writeFileSync(path.join(base, "owner.pid"), String(o.owner));
  if (o.old) {
    const t = new Date(Date.now() - 3600_000);
    for (const f of [path.join(base, "data", "PG_VERSION"), path.join(base, "data"), base, dir]) utimesSync(f, t, t);
  }
  return dir;
}

describe("sweepStaleTempClusters", () => {
  it("removes dead clusters, keeps live/young/unrelated ones", async () => {
    const dead = await deadPid();
    const staleTest = fakeCluster("bp-server-test-pg-stale", { postmaster: dead, owner: dead });
    const staleE2e = fakeCluster("bp-e2e-stale", { nested: true, postmaster: dead, owner: dead });
    const noOwnerOld = fakeCluster("bp-e2e-noowner", { nested: true, postmaster: null, owner: null, old: true });
    const young = fakeCluster("bp-server-test-pg-young", { postmaster: null, owner: null });
    const liveOwner = fakeCluster("bp-server-test-pg-live", { postmaster: dead, owner: process.pid });
    const keep = fakeCluster("bp-server-test-pg-self", { postmaster: dead, owner: dead });
    const unrelated = path.join(root, "bp-agent-scratch-x");
    mkdirSync(unrelated);
    const other = fakeCluster("not-bp-cluster", { postmaster: dead, owner: dead });

    const r = sweepStaleTempClusters({ tmpDir: root, keep, minAgeMs: 10 * 60_000 });

    expect(r.removed.sort()).toEqual([noOwnerOld, staleE2e, staleTest].sort());
    expect(r.stopped).toEqual([]);
    for (const d of [noOwnerOld, staleE2e, staleTest]) expect(existsSync(d)).toBe(false);
    for (const d of [young, liveOwner, keep, unrelated, other]) expect(existsSync(d)).toBe(true);
    expect(r.kept).toEqual(expect.arrayContaining([young, liveOwner]));
  });

  it("removes long-untouched bp-agent* scratch dirs and keeps recent ones", () => {
    const old = new Date(Date.now() - 7 * 3600_000);
    const stale = path.join(root, "bp-agent-scratch2-stale");
    mkdirSync(path.join(stale, "sandbox"), { recursive: true });
    writeFileSync(path.join(stale, "sandbox", "f.txt"), "x");
    for (const f of [path.join(stale, "sandbox", "f.txt"), path.join(stale, "sandbox"), stale]) utimesSync(f, old, old);
    const recent = path.join(root, "bp-agent-disks-recent");
    mkdirSync(recent);
    const oldButTouched = path.join(root, "bp-agent-scratch-touched");
    mkdirSync(oldButTouched);
    writeFileSync(path.join(oldButTouched, "live.txt"), "x"); // fresh entry: a run in progress
    utimesSync(oldButTouched, old, old);
    const notAgent = path.join(root, "bp-other-old");
    mkdirSync(notAgent);
    utimesSync(notAgent, old, old);

    const r = sweepStaleTempClusters({ tmpDir: root });

    expect(r.removed).toContain(stale);
    expect(existsSync(stale)).toBe(false);
    for (const d of [recent, oldButTouched, notAgent]) expect(existsSync(d)).toBe(true);
  });
});
