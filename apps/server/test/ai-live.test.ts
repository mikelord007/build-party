/**
 * LIVE Anthropic run (opt-in: AI_LIVE=1; spends a little money). Four prompts through a real
 * server, real PostgreSQL, the real worker bundle and the real commit service, planned by the
 * configured Claude models. Records honest numbers in apps/server/test-results/ai-live.json:
 * plan latency, first token, tool rounds/calls, tokens, cache reads/writes, repairs, time to the
 * first visible result and the final status. No secrets are written or printed.
 *
 *   AI_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/ai-live.test.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, type AgentServer } from "./agents-helpers.js";

const LIVE = process.env.AI_LIVE === "1";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const outFile = path.resolve(here, "../test-results/ai-live.json");

async function finalJob(s: AgentServer, g: Parameters<typeof as>[1], worldId: string, jobId: string, timeoutMs = 300_000) {
  const t0 = Date.now();
  for (;;) {
    const job = (await as(s.baseUrl, g).get(`/api/worlds/${worldId}/jobs/${jobId}`)).body.job;
    if (job.status === "preview") {
      await as(s.baseUrl, g).post(`/api/worlds/${worldId}/jobs/${jobId}/decision`, { decision: "apply" });
    } else if (["applied", "failed", "cancelled", "conflict"].includes(job.status) || job.waitingOn === "clarification") return { job, wallMs: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { job, wallMs: Date.now() - t0, timedOut: true };
    await new Promise((r) => setTimeout(r, 250));
  }
}

describe.skipIf(!LIVE)("LIVE Anthropic planning (AI_LIVE=1)", () => {
  let s: AgentServer;
  const records: unknown[] = [];

  beforeAll(async () => {
    const env: Record<string, string | undefined> = {};
    // Load the repo-root .env without printing anything; only the Anthropic key is used.
    const before = { ...process.env };
    process.loadEnvFile(path.join(repoRoot, ".env"));
    env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY missing from .env");
    s = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } });
  }, 120_000);

  afterAll(async () => {
    if (records.length) {
      mkdirSync(path.dirname(outFile), { recursive: true });
      writeFileSync(outFile, JSON.stringify({ recordedAt: new Date().toISOString(), provider: "anthropic", note: "Live run; numbers as measured, single sample each.", runs: records }, null, 2));
    }
    await s?.stop();
  }, 120_000);

  it("castle on the selected hill, towers by the gate, only the left one blue, forest around the castle", async () => {
    const owner = await newGuest(s.baseUrl, "Live");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Live agents" });
    const worldId = w.body.worldId as string;
    const lm = await landmarks(s, worldId);
    const hill = lm.hilltop ?? lm.villageSite ?? lm.spawn;
    const player = { position: [hill[0], hill[1], hill[2] - 50] as [number, number, number], facingYawDeg: 0 };

    const run = async (label: string, prompt: string, sel: unknown) => {
      const head = (await stateOf(s, worldId)).head.revision;
      const t0 = Date.now();
      const j = await submit(s.baseUrl, owner, worldId, { prompt, selection: sel, baseRevision: head });
      expect(j.r.status).toBe(202);
      const { job, wallMs, timedOut } = await finalJob(s, owner, worldId, j.jobId);
      const rows = (await s.db.query<{ category: string; input_tokens: string; output_tokens: string; estimated_cost_micros: string }>(`SELECT category, input_tokens, output_tokens, estimated_cost_micros FROM usage_ledger WHERE job_id = $1 ORDER BY category`, [j.jobId])).rows;
      const rec = {
        label,
        prompt,
        status: job.status,
        timedOut: timedOut ?? false,
        error: job.error ? { code: job.error.code, message: String(job.error.message).slice(0, 200) } : null,
        provider: job.provider,
        planner: job.planner
          ? { model: job.planner.model, fastPath: job.planner.fastPath, latencyMs: job.planner.latencyMs, firstTokenMs: job.planner.firstTokenMs, toolRounds: job.planner.toolRounds, toolCalls: job.planner.toolCalls, usage: job.planner.usage, contextTokens: job.planner.contextTokens, repairs: (job.planner.repairs ?? []).map((r: any) => ({ code: r.code, action: r.action, ms: r.ms })) }
          : null,
        steps: job.plan?.steps?.map((x: any) => `${x.id}:${x.tool}`) ?? [],
        timeToFirstVisibleMs: job.result?.firstVisibleMs ?? null,
        wallMs,
        submitToDoneMs: Date.now() - t0,
        notes: job.result?.notes ?? [],
        usageLedger: rows.map((r) => ({ category: r.category, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), costUsd: Number(r.estimated_cost_micros) / 1e6 })),
      };
      records.push(rec);
      return { job, jobId: j.jobId };
    };

    const castle = await run("castle", "build a castle on this hill", selection({ revision: w.body.revision, hit: [hill[0], hill[1], hill[2]], player }));
    expect(["applied", "failed", "conflict"]).toContain(castle.job.status);

    let st = await stateOf(s, worldId);
    await run("towers", "put two little towers beside the gate but leave room for horses", selection({ revision: st.head.revision, player }));

    st = await stateOf(s, worldId);
    const towers = Object.values(st.state.entities).filter((e) => e.tags.includes("tower") || /tower/i.test(e.name)).filter((e) => !e.tags.includes("castle"));
    const pick = towers.filter((e) => e.author.jobId && e.author.jobId !== castle.jobId).slice(0, 2);
    await run("paint-left", "make only the left one blue", selection({ revision: st.head.revision, selected: (pick.length ? pick : towers.slice(0, 2)).map((e) => ({ id: e.id, version: e.version })), player }));

    st = await stateOf(s, worldId);
    await run("forest", "plant a forest around the castle", selection({ revision: st.head.revision, player }));
    expect(records).toHaveLength(4);
  }, 1_500_000);
});
