/**
 * Sandbox boundary (security acceptance 8) for the Archil adapter, against a FAKE Archil client that
 * records every sandbox create / run request (no network, no key, no spend):
 *  - no control-plane key reaches a sandbox: refused by name AND by value (any env name);
 *  - read-only mounts stay read-only in the create request;
 *  - argv goes out as one single-quoted shell word per item (no expansion of hostile strings);
 *  - the local provider applies the same value check when given the secret values.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ArchilSandboxProvider, LocalSandboxProvider } from "../src/index.js";

const API_KEY = "archil-fake-api-key-0123456789abcdef";
const OTHER_SECRET = "sk-ant-api03-FAKE-not-a-real-key-0123456789";

interface Recorded {
  creates: any[];
  runs: { command: string; env: Record<string, string> | undefined }[];
}

function fakeArchil(): { client: any; rec: Recorded } {
  const rec: Recorded = { creates: [], runs: [] };
  let n = 0;
  const make = (spec: any) => {
    const s: any = {
      id: `sbx-${String(++n).padStart(12, "0")}`,
      name: spec.name,
      status: "running",
      labels: spec.labels ?? {},
      mounts: (spec.mounts ?? []).map((m: any) => ({ diskId: m.disk, path: m.path, readOnly: !!m.readOnly, conditional: !!m.conditional })),
      createdAt: new Date(),
      runningAt: new Date(),
      maxTtlSeconds: spec.maxTtlSeconds ?? 600,
      async run(command: string, opts: { env?: Record<string, string> }) {
        rec.runs.push({ command, env: opts.env });
        return {
          output: { async *[Symbol.asyncIterator]() {} },
          wait: async () => ({ status: "completed", exitCode: 0 }),
          kill: async () => undefined,
          disconnect: async () => undefined,
        };
      },
      refresh: async () => s,
      stop: async () => ((s.status = "stopped"), s),
      delete: async () => void (s.status = "deleted"),
      files: { uploadFile: async () => undefined, downloadFile: async () => undefined },
    };
    return s;
  };
  const all: any[] = [];
  const client = {
    sandboxes: {
      async create(spec: any) {
        rec.creates.push(JSON.parse(JSON.stringify(spec)));
        const s = make(spec);
        all.push(s);
        return s;
      },
      async get(id: string) {
        const s = all.find((x) => x.id === id);
        if (!s) throw Object.assign(new Error("not found"), { status: 404 });
        return s;
      },
    },
  };
  return { client, rec };
}

/** True when any recorded request carries one of the secret values (never returns the value). */
function carriesSecret(rec: Recorded, secrets: string[]): boolean {
  const text = JSON.stringify(rec);
  return secrets.some((s) => text.includes(s));
}

describe("ArchilSandboxProvider boundary (fake Archil client)", () => {
  it("create: read-only world mount, no secrets in the request; secret env refused by name and by value", async () => {
    const { client, rec } = fakeArchil();
    const p = new ArchilSandboxProvider({ client, secretValues: [API_KEY, OTHER_SECRET] });
    const info = await p.create({ name: "bp-test-ws", mounts: [{ diskId: "dsk-0123456789abcdef", path: "/world", readOnly: true }], env: { BP_ROLE: "worker" } });
    expect(rec.creates).toHaveLength(1);
    expect(rec.creates[0].mounts).toEqual([{ disk: "dsk-0123456789abcdef", path: "/world", readOnly: true }]);
    expect(info.mounts[0]).toMatchObject({ path: "/world", readOnly: true });
    expect(carriesSecret(rec, [API_KEY, OTHER_SECRET])).toBe(false);

    // By name (whatever the value) ...
    for (const name of ["ARCHIL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MESHY_API_KEY", "SESSION_SECRET", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY"]) {
      await expect(p.create({ name: "bp-test-x", env: { [name]: "x" } }), name).rejects.toMatchObject({ code: "Invalid" });
      await expect(p.exec(info.id, ["node", "-v"], { timeoutMs: 1000, maxOutputBytes: 100, env: { [name]: "x" } }), name).rejects.toMatchObject({ code: "Invalid" });
    }
    // ... and by value under an innocent name.
    for (const v of [API_KEY, OTHER_SECRET, `prefix-${API_KEY}`]) {
      await expect(p.create({ name: "bp-test-y", env: { HARMLESS: v } })).rejects.toMatchObject({ code: "Invalid" });
      await expect(p.exec(info.id, ["node", "-v"], { timeoutMs: 1000, maxOutputBytes: 100, env: { HARMLESS: v } })).rejects.toMatchObject({ code: "Invalid" });
    }
    expect(rec.creates).toHaveLength(1);
    expect(rec.runs).toHaveLength(0);
    expect(carriesSecret(rec, [API_KEY, OTHER_SECRET])).toBe(false);
  });

  it("the API key the provider was built with is always a refused value", async () => {
    const { client, rec } = fakeArchil();
    // apiKey given => the SDK client is built from it; pass the fake client too so nothing is called.
    const p = new ArchilSandboxProvider({ client, apiKey: API_KEY, region: "aws-us-east-1" });
    await expect(p.create({ name: "bp-test-z", env: { X: API_KEY } })).rejects.toMatchObject({ code: "Invalid" });
    expect(rec.creates).toHaveLength(0);
  });

  it("exec: argv is quoted word by word, never re-parsed; shell builtins that eval are refused", async () => {
    const { client, rec } = fakeArchil();
    const p = new ArchilSandboxProvider({ client });
    const { id } = await p.create({ name: "bp-test-argv" });
    const hostile = ["$(id)", "`id`", "a;b", "it's", "&& curl evil", "\n rm -rf /"];
    await p.exec(id, ["node", "/work/bin/worker.bundle.mjs", "run", "--job", ...hostile], { timeoutMs: 5000, maxOutputBytes: 1000 });
    expect(rec.runs[0]!.command).toBe(["node", "/work/bin/worker.bundle.mjs", "run", "--job", ...hostile].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" "));
    for (const prog of ["eval", "source", ".", "exec", "sh -c", "$(id)"]) {
      await expect(p.exec(id, [prog, "x"], { timeoutMs: 1000, maxOutputBytes: 100 }), prog).rejects.toMatchObject({ code: "Invalid" });
    }
    expect(rec.runs).toHaveLength(1);
  });
});

describe("LocalSandboxProvider value check", () => {
  const RUNNER = fileURLToPath(new URL("./fixtures/runner.mjs", import.meta.url));
  let dir = "";
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("refuses a live secret value under any env name when given secretValues", async () => {
    dir = await mkdtemp(join(tmpdir(), "bp-archil-boundary-"));
    const p = new LocalSandboxProvider({ scratchRoot: dir, runners: { "bp-worker": RUNNER }, secretValues: [OTHER_SECRET] });
    await expect(p.create({ image: "bp-worker", env: { HARMLESS: OTHER_SECRET } })).rejects.toMatchObject({ code: "Invalid" });
    const { id } = await p.create({ image: "bp-worker" });
    await expect(p.exec(id, ["bp-worker", "env"], { timeoutMs: 5000, maxOutputBytes: 10_000, env: { HARMLESS: `x${OTHER_SECRET}` } })).rejects.toMatchObject({ code: "Invalid" });
    await p.destroy(id);
  });
});
