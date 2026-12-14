/**
 * Sandbox boundary (security acceptance 8), server side. No DB, no network, no Archil account:
 *  - model-chosen tools are an allow-list (plan step tools are an enum; read-tool calls by unknown or
 *    prototype-chain names are answered with `unknownTool` and nothing executes);
 *  - behaviours are data: documents with code-like fields are rejected by the compiler;
 *  - the agent workspace in Archil mode (fake Archil client recording every request) mounts the
 *    world READ-ONLY, passes no env and no control-plane key into the sandbox, and refuses a secret
 *    value smuggled into an env map under an innocent name.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileBehaviour, doc } from "@buildparty/game-sdk";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type AnyToolSpec, executeToolCalls } from "../src/ai/provider.js";
import { ACT_TOOLS, Plan } from "../src/orchestrator/plan.js";
import { readTools } from "../src/orchestrator/tools.js";
import { ARCHIL_WORLD_MOUNT, Workspaces } from "../src/orchestrator/workspace.js";

const HOSTILE = ["__proto__", "constructor", "toString", "hasOwnProperty", "eval", "Function", "exec", "runShell", "child_process", "require"];

describe("model-chosen tools are an allow-list", () => {
  it("plan steps may only name act tools", () => {
    const step = (tool: string) => ({ id: "s", tool, label: "x", argsJson: "{}", dependsOn: [], waitFor: null });
    const plan = (tool: string) => ({ reply: "x", intent: "build", costCategory: "cheap", clarification: null, affectedEntityIds: [], produces: [], steps: [step(tool)], successConditions: [], preview: false });
    expect(Plan.safeParse(plan("generateStructure")).success).toBe(true);
    for (const t of HOSTILE) expect(Plan.safeParse(plan(t)).success, t).toBe(false);
    expect([...ACT_TOOLS].some((t) => HOSTILE.includes(t))).toBe(false);
  });

  it("read-tool calls by unknown / prototype names are refused and nothing executes", async () => {
    let executed = 0;
    const tools: AnyToolSpec[] = [{ name: "inspectWorld", description: "d", input: z.strictObject({}), permission: "read", execute: async () => ((executed += 1), {}) }];
    const calls = HOSTILE.map((name, i) => ({ id: `c${i}`, name, input: {} }));
    const out = await executeToolCalls(calls, tools, { allowed: ["read", "propose", "generate"], budgetRemaining: 100, signal: new AbortController().signal, startIndex: 0 });
    expect(out.map((o) => o.ok)).toEqual(HOSTILE.map(() => false));
    expect(out.map((o) => JSON.parse(o.content).code)).toEqual(HOSTILE.map(() => "unknownTool"));
    expect(executed).toBe(0);
    // The real read tool set has no tool that runs code.
    const names = readTools(() => {
      throw new Error("not called");
    }).map((t) => t.name);
    for (const n of names) expect(HOSTILE).not.toContain(n);
  });
});

describe("behaviours are data, not code", () => {
  it("the compiler rejects code-like actions, triggers and fields", () => {
    const ok = compileBehaviour(doc("t", { rules: [{ on: { type: "interact" }, do: [{ type: "sound", name: "ding" }] }] }));
    expect(ok.ok).toBe(true);
    const bad: unknown[] = [
      { ...doc("t", { rules: [] }), rules: [{ on: { type: "interact" }, do: [{ type: "script", code: "process.exit(1)" }] }] },
      { ...doc("t", { rules: [] }), rules: [{ on: { type: "interact" }, do: [{ type: "eval", source: "globalThis.x=1" }] }] },
      { ...doc("t", { rules: [] }), rules: [{ on: { type: "code", js: "while(true){}" }, do: [] }] },
      { ...doc("t", { rules: [] }), rules: [{ on: { type: "interact" }, do: [{ type: "sound", name: "ding", onPlay: "require('child_process')" }] }] },
      "module.exports = () => process.exit(1)",
    ];
    for (const b of bad) expect(compileBehaviour(b).ok, JSON.stringify(b).slice(0, 80)).toBe(false);
    expect((globalThis as { x?: unknown }).x).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Agent workspace in Archil mode against a FAKE Archil client (records every request)
// ---------------------------------------------------------------------------------------------

const FAKE_SECRETS = {
  ARCHIL_API_KEY: "archil-FAKE-key-not-real-7f3a9c2e1b",
  ANTHROPIC_API_KEY: "sk-ant-api03-FAKE-not-a-real-key-5d8e2a",
  SESSION_SECRET: "fake-session-secret-not-real-0123456789abcdef",
  DATABASE_URL: "postgres://bp:FakeDbPassw0rd-xyz@db.invalid:5432/bp",
};

function recordingArchil(bundleSha: string) {
  const rec = { creates: [] as any[], runs: [] as { command: string; env: unknown }[], uploads: [] as { path: string; bytes: Uint8Array }[] };
  const all: any[] = [];
  const client = {
    sandboxes: {
      async create(spec: any) {
        rec.creates.push(JSON.parse(JSON.stringify(spec)));
        const s: any = {
          id: `sbx-${String(all.length + 1).padStart(12, "0")}`,
          name: spec.name,
          status: "running",
          labels: spec.labels ?? {},
          mounts: (spec.mounts ?? []).map((m: any) => ({ diskId: m.disk, path: m.path, readOnly: !!m.readOnly, conditional: false })),
          createdAt: new Date(),
          runningAt: new Date(),
          maxTtlSeconds: spec.maxTtlSeconds ?? 600,
          async run(command: string, opts: { env?: unknown }) {
            rec.runs.push({ command, env: opts.env ?? null });
            const out = command.includes("createHash") ? [{ stream: "stdout", data: new TextEncoder().encode(bundleSha) }] : [];
            return {
              output: {
                async *[Symbol.asyncIterator]() {
                  yield* out;
                },
              },
              wait: async () => ({ status: "completed", exitCode: 0 }),
              kill: async () => undefined,
              disconnect: async () => undefined,
            };
          },
          refresh: async () => s,
          stop: async () => ((s.status = "stopped"), s),
          start: async () => ((s.status = "running"), s),
          delete: async () => void (s.status = "deleted"),
          files: {
            uploadFile: async (data: Uint8Array, p: string) => void rec.uploads.push({ path: p, bytes: data }),
            downloadFile: async () => {
              throw Object.assign(new Error("cat: no such file"), { status: 404 });
            },
          },
        };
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

/** Minimal Db stand-in answering the workspace's own queries. */
function fakeDb(diskId: string) {
  return {
    async query(sql: string) {
      if (sql.includes("storage_disk_id")) return { rows: [{ diskId }] };
      if (/SELECT id, provider_sandbox_id/.test(sql)) return { rows: [] };
      if (/SELECT id FROM sandboxes/.test(sql)) return { rows: [{ id: "sbx_row_1" }] };
      return { rows: [] };
    },
  };
}

/** Names of the secrets found in `text` (never the values). */
function leaked(text: string): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(FAKE_SECRETS)) {
    const pw = k === "DATABASE_URL" ? new URL(v).password : null;
    if (text.includes(v) || (pw && text.includes(pw))) out.push(k);
  }
  return out;
}

describe("agent workspace (Archil mode, fake client)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bp-sec-ws-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("mounts the world read-only, passes no env or key into the sandbox, refuses smuggled secret values", async () => {
    const bundlePath = path.join(dir, "worker.bundle.mjs");
    writeFileSync(bundlePath, "// fake worker bundle (never executed)\n");
    const sha = createHash("sha256").update("// fake worker bundle (never executed)\n").digest("hex");
    const { client, rec } = recordingArchil(sha);
    const diskId = "dsk-0123456789abcdef";
    const secretValues = [...Object.values(FAKE_SECRETS), new URL(FAKE_SECRETS.DATABASE_URL).password];
    const ws = new Workspaces({ db: fakeDb(diskId) as never, storage: { provider: "archil", storage: { client } } as never, bundlePath, scratchRoot: dir, namePrefix: "bp-test-", secretValues });
    try {
      expect(ws.mode).toBe("archil");
      const r = await ws.runTool(
        { userId: "usr_a", worldId: "wld_a", branchId: "main" },
        { workerJobId: "job_sec_1", tool: "inspectWorld", args: { query: "summary" } as never, seed: 1, world: { revisionId: "rev_1", manifestHash: "sha256:abc" } },
      );
      expect(r.outcome).toBe("exited");
      // Create request: exactly one read-only mount of the world disk, no env, no secrets.
      expect(rec.creates).toHaveLength(1);
      expect(rec.creates[0].mounts).toEqual([{ disk: diskId, path: ARCHIL_WORLD_MOUNT, readOnly: true }]);
      expect(rec.creates[0].env).toBeUndefined();
      // Every command and env the sandbox saw, and every uploaded file but the bundle itself.
      expect(rec.runs.length).toBeGreaterThanOrEqual(3);
      expect(rec.runs.every((x) => x.env === null)).toBe(true);
      const worker = rec.runs.find((x) => x.command.includes("worker.bundle.mjs") && x.command.includes("'run'"));
      expect(worker?.command).toBe("'node' '/work/bin/worker.bundle.mjs' 'run' '--job' '/work/jobs/job_sec_1'");
      const jobInput = rec.uploads.find((u) => u.path.endsWith("job-input.json"));
      expect(JSON.parse(new TextDecoder().decode(jobInput!.bytes)).worldRef.mount).toBe(ARCHIL_WORLD_MOUNT);
      const seen = JSON.stringify({ creates: rec.creates, runs: rec.runs, uploads: rec.uploads.map((u) => ({ path: u.path, text: new TextDecoder().decode(u.bytes) })) });
      expect(leaked(seen)).toEqual([]);
      expect(seen).not.toMatch(/ARCHIL_API_KEY|ANTHROPIC_API_KEY|SESSION_SECRET|DATABASE_URL|OPENAI_API_KEY|MESHY_API_KEY/);
      // The workspace provider refuses a live secret value under an innocent env name (and by name).
      const sbx = ws.liveSandboxIds()[0]!;
      for (const [name, v] of Object.entries(FAKE_SECRETS)) {
        await expect(ws.provider.exec(sbx, ["node", "-v"], { timeoutMs: 1000, maxOutputBytes: 100, env: { HARMLESS: v } }), name).rejects.toMatchObject({ code: "Invalid" });
        await expect(ws.provider.exec(sbx, ["node", "-v"], { timeoutMs: 1000, maxOutputBytes: 100, env: { [name]: "x" } }), name).rejects.toMatchObject({ code: "Invalid" });
      }
    } finally {
      await ws.closeAll({ destroy: true });
    }
  });
});
