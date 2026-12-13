import { mkdtemp, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandboxProvider, recordOperations } from "../src/index.js";

const RUNNER = fileURLToPath(new URL("./fixtures/runner.mjs", import.meta.url));

describe("LocalSandboxProvider (allow-listed trusted runner only; NOT Archil)", () => {
  let dir: string;
  let p: LocalSandboxProvider;
  let id: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "bp-archil-sbx-"));
    p = new LocalSandboxProvider({ scratchRoot: dir, runners: { "bp-worker": RUNNER } });
    id = (await p.create({ image: "bp-worker", env: { BP_JOB: "job_1" }, timeoutMs: 60_000, labels: { t: "1" } })).id;
  });
  afterAll(async () => {
    await p.destroy(id).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it("labels itself local and reports capabilities honestly", async () => {
    const info = await p.get(id);
    expect(info.provider).toBe("local");
    expect(p.capabilities).toMatchObject({ provider: "local", arbitraryCommands: false, mounts: false, fork: false });
    expect(p.remainingMs(info)).toBeGreaterThan(0);
  });

  it("refuses anything but the allow-listed runner", async () => {
    for (const argv of [["node", "-e", "1"], ["sh", "-c", "id"], ["cmd.exe", "/c", "dir"], [RUNNER], ["bp-worker; id"]]) {
      await expect(p.exec(id, argv, { timeoutMs: 5000, maxOutputBytes: 1000 }), argv.join(" ")).rejects.toMatchObject({ code: "Forbidden" });
    }
    await expect(p.create({ image: "not-allowed" })).rejects.toMatchObject({ code: "Forbidden" });
    await expect(p.create({ image: "bp-worker", mounts: [{ diskId: "dsk-0000000000000000", path: "/mnt/w" }] })).rejects.toMatchObject({ code: "Unsupported" });
  });

  it("passes argv verbatim with no shell (injection strings stay literal)", async () => {
    const args = ["$(id)", "a;b", "`x`", "it's", "a b", "%PATH%", "&& echo pwned"];
    const r = await p.exec(id, ["bp-worker", "echo-args", ...args], { timeoutMs: 10_000, maxOutputBytes: 10_000 });
    expect(r.status).toBe("exited");
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(args);
  });

  it("uses an env allow-list and refuses secrets", async () => {
    process.env.BP_TEST_LEAK_ME = "leak";
    const r = await p.exec(id, ["bp-worker", "env"], { timeoutMs: 10_000, maxOutputBytes: 100_000, env: { EXTRA: "1" } });
    const keys = JSON.parse(r.stdout) as string[];
    expect(keys).toContain("BP_JOB");
    expect(keys).toContain("EXTRA");
    expect(keys).not.toContain("BP_TEST_LEAK_ME");
    expect(keys.some((k) => /ARCHIL|ANTHROPIC/.test(k))).toBe(false);
    delete process.env.BP_TEST_LEAK_ME;
    await expect(p.exec(id, ["bp-worker", "env"], { timeoutMs: 1000, maxOutputBytes: 10, env: { ARCHIL_API_KEY: "x" } })).rejects.toMatchObject({ code: "Invalid" });
  });

  it("enforces the output cap by killing the process", async () => {
    const seen: number[] = [];
    const r = await p.exec(id, ["bp-worker", "spam"], { timeoutMs: 20_000, maxOutputBytes: 10_000, onOutput: (_s, d) => seen.push(d.byteLength) });
    expect(r.status).toBe("output-limit");
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(10_000);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("enforces the timeout by killing the process", async () => {
    const r = await p.exec(id, ["bp-worker", "sleep", "60000"], { timeoutMs: 400, maxOutputBytes: 1000 });
    expect(r.status).toBe("timeout");
    expect(r.ms).toBeLessThan(10_000);
  });

  it("kills on cancel", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await p.exec(id, ["bp-worker", "sleep", "60000"], { timeoutMs: 30_000, maxOutputBytes: 1000, signal: ac.signal });
    expect(r.status).toBe("cancelled");
  });

  it("reports non-zero exit codes", async () => {
    const r = await p.exec(id, ["bp-worker", "exit", "3"], { timeoutMs: 10_000, maxOutputBytes: 1000 });
    expect(r).toMatchObject({ status: "exited", exitCode: 3 });
  });

  it("confines upload/download to the scratch dir with size limits", async () => {
    await p.upload(id, "/work/jobs/j1/in.txt", new TextEncoder().encode("hello"), { maxBytes: 100 });
    expect(new TextDecoder().decode(await p.download(id, "/work/jobs/j1/in.txt", { maxBytes: 100 }))).toBe("hello");
    await expect(p.download(id, "/work/jobs/j1/in.txt", { maxBytes: 2 })).rejects.toMatchObject({ code: "LimitExceeded" });
    await expect(p.upload(id, "/work/x.bin", new Uint8Array(200), { maxBytes: 100 })).rejects.toMatchObject({ code: "LimitExceeded" });
    for (const bad of ["/work/../../etc/passwd", "relative/path", "/work/a\0b", "/work/..", "C:\\Windows"]) {
      await expect(p.download(id, bad, { maxBytes: 100 }), bad).rejects.toMatchObject({ code: "Invalid" });
    }
  });

  it("refuses symlink escapes out of the scratch dir", async (ctx) => {
    const outsideDir = join(dir, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "secret");
    const jobs = join(p.scratchDir(id), "work", "jobs");
    await mkdir(jobs, { recursive: true });
    try {
      // A directory junction needs no privilege on Windows; on POSIX the type is ignored.
      await symlink(outsideDir, join(jobs, "evil"), "junction");
    } catch {
      return ctx.skip();
    }
    await expect(p.download(id, "/work/jobs/evil/secret.txt", { maxBytes: 100 })).rejects.toMatchObject({ code: "Forbidden" });
    await expect(p.upload(id, "/work/jobs/evil/planted.txt", new Uint8Array([1]), { maxBytes: 100 })).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("logs real operations", async () => {
    const rec = recordOperations(p.log);
    await p.exec(id, ["bp-worker", "echo-args"], { timeoutMs: 10_000, maxOutputBytes: 100 });
    rec.stop();
    expect(rec.events[0]).toMatchObject({ op: "sandbox.exec", ok: true, provider: "local" });
    expect(rec.events[0]!.target).not.toBe(id);
  });

  it("stop kills, start resumes, pause/fork are unsupported, destroy removes scratch", async () => {
    await p.stop(id);
    await expect(p.exec(id, ["bp-worker", "echo-args"], { timeoutMs: 1000, maxOutputBytes: 10 })).rejects.toMatchObject({ code: "Invalid" });
    await p.start(id);
    await expect(p.pause(id)).rejects.toMatchObject({ code: "Unsupported" });
    await expect(p.fork(id)).rejects.toMatchObject({ code: "Unsupported" });
    const other = (await p.create({ image: "bp-worker" })).id;
    await p.destroy(other);
    expect(await p.status(other)).toBe("deleted");
  });
});
