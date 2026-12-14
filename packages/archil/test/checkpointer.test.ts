/**
 * ArchilCliCheckpointer against a fake Archil client: the warm tool-sandbox pool (lazy, reused in
 * bursts, idle expiry, recreated when lost, disposed), credential hygiene, and the fused chain
 * script executed by a REAL `sh` with a fake `archil` CLI on PATH (skipped when no sh).
 */
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArchilCliCheckpointer, createOperationLog, defaultKeepWarmMs, markerSteps } from "../src/index.js";

const sh = spawnSync("sh", ["-c", "printf ok"], { encoding: "utf8", windowsHide: true });
const hasSh = sh.status === 0 && sh.stdout === "ok";

let dir: string;
let bin: string;
let logFile: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bp-archil-ckpt-"));
  bin = join(dir, "bin");
  logFile = join(dir, "archil.log");
  await import("node:fs/promises").then((fs) => fs.mkdir(bin, { recursive: true }));
  // Fake CLI: logs argv (one word per line, NUL-free) and whether the token reached it; FAIL_STEP makes a step fail.
  const script = [
    "#!/bin/sh",
    `log='${logFile.replace(/\\/g, "/")}'`,
    'cmd="$1"; printf "%s" "$1" >> "$log"; shift; for a in "$@"; do printf " [%s]" "$a" >> "$log"; done',
    'if [ -n "${ARCHIL_MOUNT_TOKEN:-}" ]; then printf " token" >> "$log"; fi; printf "\\n" >> "$log"',
    'if [ "${FAIL_STEP:-}" = "$cmd" ]; then echo "fake failure" >&2; exit 1; fi',
    "exit 0",
  ].join("\n");
  await writeFile(join(bin, "archil"), `${script}\n`);
  await chmod(join(bin, "archil"), 0o755);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

interface FakeSandbox {
  id: string;
  name: string;
  status: string;
  labels: Record<string, string>;
  mounts: unknown[];
  createdAt: Date;
  runningAt: Date;
  maxTtlSeconds: number;
  env?: Record<string, string>;
  runs: { command: string; env: Record<string, string> }[];
  run(command: string, opts: { env?: Record<string, string> }): Promise<unknown>;
  refresh(): Promise<FakeSandbox>;
  stop(): Promise<FakeSandbox>;
  delete(): Promise<void>;
}

function fakeClient(extraEnv: Record<string, string> = {}) {
  const all: FakeSandbox[] = [];
  let n = 0;
  const notFound = () => Object.assign(new Error("sandbox not found"), { status: 404 });
  const client = {
    sandboxes: {
      async create(spec: { name: string; env?: Record<string, string>; labels?: Record<string, string>; maxTtlSeconds?: number }) {
        const s: FakeSandbox = {
          id: `sbx-${(++n).toString().padStart(12, "0")}`,
          name: spec.name,
          status: "running",
          labels: spec.labels ?? {},
          mounts: [],
          createdAt: new Date(),
          runningAt: new Date(),
          maxTtlSeconds: spec.maxTtlSeconds ?? 600,
          ...(spec.env ? { env: spec.env } : {}),
          runs: [],
          async run(command, opts) {
            if (s.status !== "running") throw notFound();
            const env = { ...(opts.env ?? {}) };
            s.runs.push({ command, env });
            // Guest mount points live under /mnt; keep them inside the temp dir on the test host.
            const hostCommand = command.split("'/mnt/").join(`'${dir.replace(/\\/g, "/")}/mnt/`);
            const child = spawn("sh", ["-c", hostCommand], { env: { ...process.env, ...extraEnv, ...env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, windowsHide: true });
            const chunks: { stream: "stdout" | "stderr"; data: Uint8Array }[] = [];
            let done = false;
            let wake: (() => void) | undefined;
            child.stdout.on("data", (b: Buffer) => (chunks.push({ stream: "stdout", data: new Uint8Array(b) }), wake?.()));
            child.stderr.on("data", (b: Buffer) => (chunks.push({ stream: "stderr", data: new Uint8Array(b) }), wake?.()));
            const exit = new Promise<number>((res) => child.on("close", (c) => ((done = true), wake?.(), res(c ?? 1))));
            return {
              output: {
                async *[Symbol.asyncIterator]() {
                  for (;;) {
                    if (chunks.length) yield chunks.shift()!;
                    else if (done) return;
                    else await new Promise<void>((r) => (wake = r));
                  }
                },
              },
              wait: async () => ({ status: "completed", exitCode: await exit }),
              kill: async () => void child.kill(),
              disconnect: async () => undefined,
            };
          },
          async refresh() {
            if (s.status === "deleted") throw notFound();
            return s;
          },
          async stop() {
            s.status = "stopped";
            return s;
          },
          async delete() {
            s.status = "deleted";
          },
        };
        all.push(s);
        return s;
      },
      async get(id: string) {
        const s = all.find((x) => x.id === id);
        if (!s || s.status === "deleted") throw notFound();
        return s;
      },
    },
  };
  return { client, all };
}

function fakeDisk() {
  const revoked: string[] = [];
  let k = 0;
  return {
    revoked,
    disk: {
      organization: "org",
      name: "bp-test-disk",
      async addUser() {
        k++;
        return { token: `tok-secret-value-${k}-abcdefgh`, identifier: `u${k}` };
      },
      async removeTokenUser(id: string) {
        revoked.push(id);
      },
    },
  };
}

const live = (all: FakeSandbox[]) => all.filter((s) => s.status === "running");

describe("checkpointer warm pool", () => {
  it("defaults: warm in servers, off under test runners", () => {
    expect(defaultKeepWarmMs({})).toBe(120_000);
    expect(defaultKeepWarmMs({ VITEST: "true" })).toBe(0);
    expect(defaultKeepWarmMs({ NODE_ENV: "test" })).toBe(0);
    const { client } = fakeClient();
    expect(new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog() }).warmMs).toBe(0);
  });

  it("parses step markers", () => {
    expect(markerSteps("@start 1765600000000\nnoise\n@mkdir 1765600000010\n@mount 1765600000300\n")).toEqual([
      { step: "chain.mkdir", ms: 10, ok: true },
      { step: "chain.mount", ms: 290, ok: true },
    ]);
  });

  it.skipIf(!hasSh)("a burst reuses ONE tool sandbox; one exec per checkpoint; token only in that exec's env, always revoked; dispose cleans up", { timeout: 60_000 }, async () => {
    await writeFile(logFile, "");
    const { client, all } = fakeClient();
    const { disk, revoked } = fakeDisk();
    const cp = new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog(), keepWarmMs: 60_000, secretValues: ["key-should-never-leak"] });
    const t1 = await cp.create(disk as never, "cp-1", undefined);
    const t2 = await cp.create(disk as never, "cp-2", "br-1");
    const t3 = await cp.create(disk as never, "it's; $(rm -rf /)", undefined);
    expect([t1.warm, t2.warm, t3.warm]).toEqual([false, true, true]);
    expect(all.length).toBe(1);
    expect(all[0]!.env).toBeUndefined();
    expect(all[0]!.runs.length).toBe(3);
    expect(t2.steps.map((s) => s.step)).toEqual(["token.mint", "chain", "chain.mkdir", "chain.mount", "chain.sync", "chain.checkpoints.create", "chain.unmount", "token.revoke"]);
    for (const r of all[0]!.runs) {
      expect(Object.keys(r.env)).toEqual(["ARCHIL_MOUNT_TOKEN"]);
      expect(r.command).not.toContain(r.env.ARCHIL_MOUNT_TOKEN);
    }
    expect(revoked).toEqual(["u1", "u2", "u3"]);
    const log = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(log.length).toBe(12);
    expect(log[0]).toMatch(/^mount \[org\/bp-test-disk\] \[[^\]]*\/mnt\/bp-ckpt-[0-9a-f]{8}\] \[--region\] \[aws-us-east-1\] token$/);
    expect(log[4]).toMatch(/^mount .* \[--branch\] \[br-1\] token$/);
    expect(log[10]).toMatch(/^checkpoints \[create\] \[[^\]]*\/mnt\/bp-ckpt-[0-9a-f]{8}\] \[it's; \$\(rm -rf \/\)\]$/);
    // The token reaches `archil mount` only; it is unset for every later command.
    expect(log.filter((l) => !l.startsWith("mount")).every((l) => !l.endsWith("token"))).toBe(true);
    expect(live(all).length).toBe(1);
    expect(cp.toolSandbox).toBeDefined();
    await cp.dispose();
    expect(live(all).length).toBe(0);
    expect(cp.toolSandbox).toBeUndefined();
  });

  it.skipIf(!hasSh)("keepWarmMs 0 creates and destroys per checkpoint; idle expiry destroys a warm one", { timeout: 60_000 }, async () => {
    const { client, all } = fakeClient();
    const { disk } = fakeDisk();
    const cold = new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog(), keepWarmMs: 0 });
    const t = await cold.create(disk as never, "cp-a", undefined);
    expect(t.steps.at(-1)!.step).toBe("sandbox.destroy");
    expect(live(all).length).toBe(0);
    const warm = new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog(), keepWarmMs: 100 });
    await warm.create(disk as never, "cp-b", undefined);
    expect(live(all).length).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    expect(live(all).length).toBe(0);
    await warm.create(disk as never, "cp-c", undefined);
    expect(all.length).toBe(3);
    await warm.dispose();
  });

  it.skipIf(!hasSh)("recreates a lost warm sandbox and completes the checkpoint", { timeout: 60_000 }, async () => {
    const { client, all } = fakeClient();
    const { disk, revoked } = fakeDisk();
    const cp = new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog(), keepWarmMs: 60_000 });
    await cp.create(disk as never, "cp-1", undefined);
    all[0]!.status = "deleted"; // reaped by the platform behind our back
    const t = await cp.create(disk as never, "cp-2", undefined);
    expect(t.steps.map((s) => s.step)).toContain("sandbox.lost");
    expect(t.warm).toBe(false);
    expect(all.length).toBe(2);
    expect(revoked.length).toBe(3); // the token minted for the lost sandbox was revoked too
    await cp.dispose();
    expect(live(all).length).toBe(0);
  });

  it.skipIf(!hasSh)("a failing step unmounts, revokes, destroys the sandbox and reports a scrubbed error", { timeout: 60_000 }, async () => {
    await writeFile(logFile, "");
    const { client, all } = fakeClient({ FAIL_STEP: "sync" });
    const { disk, revoked } = fakeDisk();
    const cp = new ArchilCliCheckpointer({ client: client as never, region: "aws-us-east-1", log: createOperationLog(), keepWarmMs: 60_000 });
    await expect(cp.create(disk as never, "cp-x", undefined)).rejects.toMatchObject({ code: "Internal", message: expect.stringMatching(/sync failed/) });
    const log = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(log.map((l) => l.split(" ")[0])).toEqual(["mount", "sync", "unmount"]);
    expect(revoked).toEqual(["u1"]);
    expect(live(all).length).toBe(0);
  });
});
