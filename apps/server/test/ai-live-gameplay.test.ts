/**
 * LIVE Anthropic run of the gameplay prompts (opt-in: AI_LIVE=1; spends money). The same seven
 * prompts as agents-gameplay.test.ts, planned by the configured Claude models through the strict
 * behaviour / rules tools; each job must apply with compiled game-sdk behaviours or rules. Token
 * usage per job is printed. Run one prompt with `-t "<prompt>"` to keep spend small. No secrets are
 * written or printed (the key is loaded with process.loadEnvFile and removed from process.env).
 *
 *   AI_LIVE=1 npx pnpm@10.34.10 --filter @buildparty/server exec vitest run test/ai-live-gameplay.test.ts -t "ride"
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { selection, startAgentServer, submit, waitJob, type AgentServer } from "./agents-helpers.js";
import { addPrefab, commit, gameWorld, type GameWorld, state, tagged, type V3 } from "./gameplay-helpers.js";
import type { WorldTestServer } from "./world-helpers.js";

const LIVE = process.env.AI_LIVE === "1";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

describe.skipIf(!LIVE)("LIVE gameplay prompts (AI_LIVE=1)", () => {
  let s: AgentServer;
  const ws = () => s as unknown as WorldTestServer;
  beforeAll(async () => {
    const before = { ...process.env };
    process.loadEnvFile(path.join(repoRoot, ".env"));
    const key = process.env.ANTHROPIC_API_KEY;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    if (!key) throw new Error("ANTHROPIC_API_KEY missing from .env");
    s = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: key } });
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  }, 120_000);

  async function ask(w: GameWorld, prompt: string, sel: Omit<Parameters<typeof selection>[0], "revision"> = {}) {
    const rev = state(ws(), w.worldId).revision;
    const { jobId } = await submit(s.baseUrl, w.owner.guest, w.worldId, { prompt, selection: selection({ revision: rev, ...sel }), baseRevision: rev });
    const job = await waitJob(s.baseUrl, w.owner.guest, w.worldId, jobId, ["applied"], 300_000).catch((e) => {
      // The server log is redacted (no secrets); show the provider error behind a failed plan.
      for (const l of s.logs.filter((x) => /anthropic|invalid_request|planner/i.test(x)).slice(-6)) console.log(`[live log] ${l.slice(0, 1500)}`);
      throw e;
    });
    const u = job.planner.usage;
    console.log(`[live] "${prompt}": steps=${job.steps.map((x: any) => x.key).join(",")} toolCalls=${job.planner.toolCalls} repairs=${JSON.stringify(job.planner.repairs)} tokens in=${u.inputTokens} out=${u.outputTokens} cacheRead=${u.cacheReadTokens} cacheWrite=${u.cacheWriteTokens} requests=${u.requests}`);
    return { jobId, job, authored: Object.values(state(ws(), w.worldId).entities).filter((e) => e.author.jobId === jobId) };
  }

  it("raise it when the dragon comes close", async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    await commit(ws(), w.owner, w.worldId, [addPrefab("castle", "castle", add(w.spawn, [0, 0, 45]), {}, 180)]);
    await ask(w, "raise it when the dragon comes close", { selected: [{ id: "castle", version: state(ws(), w.worldId).entities.castle!.version }] });
    const bridge = tagged(ws(), w.worldId, "drawbridge", "castle").find((id) => state(ws(), w.worldId).entities[id]!.tags.includes("kinematic"))!;
    expect(state(ws(), w.worldId).entities[bridge]!.behaviours.length).toBeGreaterThan(0);
  }, 400_000);

  it("have a dragon circle the castle", async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    await commit(ws(), w.owner, w.worldId, [addPrefab("castle", "castle", add(w.spawn, [0, 0, 45]), {}, 180)]);
    const { authored } = await ask(w, "have a dragon circle the castle");
    expect(authored.some((e) => e.behaviours.length > 0)).toBe(true);
  }, 400_000);

  it("make it friendly and let me ride it", async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    await commit(ws(), w.owner, w.worldId, [addPrefab("dragon", "dragon", add(w.spawn, [10, 0, 10]))]);
    await ask(w, "make it friendly and let me ride it", { selected: [{ id: "dragon", version: state(ws(), w.worldId).entities.dragon!.version }] });
    expect(state(ws(), w.worldId).entities.dragon!.behaviours.length).toBeGreaterThan(0);
  }, 400_000);

  it("hide five chests around the island, give me 100 coins when I open one, first to five wins", async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    const { authored } = await ask(w, "hide five chests around the island, give me 100 coins when I open one, first to five wins");
    expect(authored.filter((e) => e.parent === null && e.behaviours.length > 0).length).toBe(5);
    expect(state(ws(), w.worldId).rules.mode).toBe("treasureHunt");
  }, 400_000);

  it("make it snow and turn the lake into ice", async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    await ask(w, "make it snow and turn the lake into ice");
    const env = state(ws(), w.worldId).environment;
    expect(env.weather.kind).toBe("snow");
    expect(env.lakeFrozen).toBe(true);
  }, 400_000);

  it("build a track around the island", async () => {
    const w = await gameWorld(ws(), { terrain: "island", builders: 0 });
    await ask(w, "build a track around the island");
    expect(state(ws(), w.worldId).rules.mode).toBe("race");
  }, 400_000);

  it("let everyone fly", async () => {
    const w = await gameWorld(ws(), { builders: 0 });
    await commit(ws(), w.owner, w.worldId, [{ op: "rules.set", field: "flightAllowed", value: false }]);
    await ask(w, "let everyone fly");
    expect(state(ws(), w.worldId).rules.flightAllowed).toBe(true);
  }, 400_000);
});
