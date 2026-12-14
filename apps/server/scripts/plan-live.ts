/**
 * Live PLAYER-PROMPT planning requests (one per prompt, a few cents each). Loads the repo-root .env
 * the way the server does (values are never printed), plans each prompt against a fresh generated
 * world with the configured provider exactly as the orchestrator's planning turn does (same system
 * prompt, context block, read tools, output schema and validation) and prints only: whether the API
 * accepted the request, the validated plan (tools, labels, compact args), token counts and latency.
 * Nothing is executed and nothing is committed.
 *
 *   npx pnpm@10.34.10 --filter @buildparty/server exec tsx --conditions=@buildparty/source scripts/plan-live.ts [--save dir] "build a banana" ...
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createWorldState, type JobRecord } from "@buildparty/protocol";
import { createAgentProvider } from "../src/ai/factory.js";
import { modelFor } from "../src/ai/models.js";
import { loadConfig } from "../src/config/config.js";
import { loadDotEnv } from "../src/config/dotenv.js";
import { buildContext, PLANNER_SYSTEM, assetProviderLine } from "../src/orchestrator/context.js";
import { isSimpleEdit, validatePlan } from "../src/orchestrator/orchestrator.js";
import { Plan, parseActArgs } from "../src/orchestrator/plan.js";
import { shapesBounds } from "@buildparty/procgen";
import { readTools } from "../src/orchestrator/tools.js";
import { WorldView } from "../src/orchestrator/world-view.js";
import { ensureDrivableVehicles } from "../src/orchestrator/vehicles.js";

const args = process.argv.slice(2);
let saveDir: string | null = null;
const prompts: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--save") saveDir = args[++i] ?? null;
  else prompts.push(args[i]!);
}
if (prompts.length === 0) prompts.push("build a banana");
loadDotEnv();
const { config } = loadConfig({ ...process.env, HOSTED: "false", NODE_ENV: "development" }, { persistDevSecret: false });
const ai = createAgentProvider(config);
const state = createWorldState({ worldId: "wld_live_plan" });
const base = new WorldView(state, null);
const spawn = base.terrain.landmarks.spawn ?? [0, base.groundY(0, 0), 0];
const player: [number, number, number] = [spawn[0]!, spawn[1]!, spawn[2]!];
const hit: [number, number, number] = [player[0], base.groundY(player[0], player[2] + 8), player[2] + 8];

for (const prompt of prompts) {
  const now = Date.now();
  const job = {
    schemaVersion: 1,
    jobId: "job_live_plan",
    creatorId: "usr_live",
    worldId: "wld_live_plan",
    branchId: "brn_main",
    baseRevision: 0,
    prompt,
    selection: { revision: 0, capturedAt: now, camera: { position: [player[0], player[1] + 2, player[2] - 4], rotation: [0, 0, 0, 1], fovDeg: 60 }, ray: null, hit: { point: hit, normal: [0, 1, 0], kind: "terrain", entityId: null }, selected: [], markedGround: null, paintedRegion: null, groupSelection: null, player: { position: player, facingYawDeg: 0 } },
    provider: { name: ai.label.name },
    status: "planning",
    steps: [],
    progress: 0,
    retryCount: 0,
    maxRetries: 2,
    timings: { createdAt: now, statusAt: now },
    costCategory: "cheap",
    fence: 0,
    operationIds: [],
  } as unknown as JobRecord;
  const view = new WorldView(state, job.selection);
  const ctx = buildContext({ job, view, thread: [], memory: "", budgetTokens: 5000, extra: process.env["PLAN_LIVE_NO_ASSET_LINE"] === "1" ? null : assetProviderLine(config.assets.provider === "meshy" && !!config.assets.meshyApiKey) });
  const fast = isSimpleEdit(prompt, 0);
  const mp = modelFor(ai.models, fast ? "fast" : "planning");
  const t0 = Date.now();
  try {
    const res = await ai.provider.run<Plan>({
      ...(mp.model ? { model: mp.model } : {}),
      effort: mp.effort,
      system: PLANNER_SYSTEM,
      context: ctx.text,
      messages: [{ role: "user", text: prompt }],
      tools: readTools(() => view),
      allowedPermissions: ["read"],
      output: { name: "plan", schema: Plan },
      limits: { maxToolCalls: 8, maxOutputTokens: 16000, maxIterations: 6, deadlineAt: Date.now() + 180_000 },
    });
    // Same post-planning rule as the orchestrator (vehicles drivable by default).
    const rule = ensureDrivableVehicles(res.output);
    const plan = rule.plan;
    const errors = validatePlan(plan, "builder");
    const steps = plan.steps.map((s) => {
      let a: Record<string, unknown> = {};
      try {
        a = JSON.parse(s.argsJson) as Record<string, unknown>;
      } catch {
        /* reported by validatePlan */
      }
      const summary: Record<string, unknown> = { id: s.id, tool: s.tool, label: s.label };
      if (s.tool === "composeShapes") {
        const parts = Array.isArray(a["parts"]) ? (a["parts"] as unknown[]) : [];
        summary["name"] = a["name"];
        summary["parts"] = parts.length;
        const parsed = parseActArgs("composeShapes", s.argsJson);
        if (parsed.ok) {
          const v = parsed.value as { parts: Parameters<typeof shapesBounds>[0]; scale: number };
          const bb = shapesBounds(v.parts);
          summary["boundingBoxM"] = [0, 1, 2].map((k) => Math.round((bb.max[k]! - bb.min[k]!) * v.scale * 100) / 100);
          summary["scale"] = v.scale;
        }
        summary["argsBytes"] = s.argsJson.length;
        if (saveDir) {
          mkdirSync(saveDir, { recursive: true });
          const file = path.join(saveDir, `${prompt.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${s.id}.json`);
          writeFileSync(file, s.argsJson);
          summary["saved"] = file;
        }
      } else summary["args"] = s.argsJson.length > 300 ? `${s.argsJson.slice(0, 300)}...` : s.argsJson;
      return summary;
    });
    console.log(JSON.stringify({ prompt, model: res.model, apiAccepted: true, intent: plan.intent, reply: plan.reply, vehicleRule: { added: rule.added, kinds: rule.kinds, modelReply: res.output.reply }, clarification: plan.clarification, steps, validationErrors: errors, toolCalls: res.toolCalls.map((c) => c.name), tokens: { input: res.usage.inputTokens, output: res.usage.outputTokens, cacheRead: res.usage.cacheReadTokens, cacheWrite: res.usage.cacheWriteTokens }, requests: res.usage.requests, wallMs: Date.now() - t0 }, null, 2));
  } catch (err) {
    const e = err as { kind?: string; message?: string };
    console.log(JSON.stringify({ prompt, apiAccepted: !/invalid_request/.test(String(e.kind ?? e.message)), error: { kind: e.kind ?? null, message: String(e.message ?? err).slice(0, 400) }, wallMs: Date.now() - t0 }, null, 2));
  }
}
