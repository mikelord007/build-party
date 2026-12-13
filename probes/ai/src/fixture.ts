/**
 * FIXTURE provider — deterministic, rule-based, NOT a language model.
 *
 * It parses the player's request with regular expressions, calls the SAME tool executors
 * (through the same validation/permission/budget path as the real adapters) and assembles a
 * BuildPlan validated by the request's Zod schema. Results are labelled `provider: "fixture"`,
 * `model: null`, every summary starts with "[fixture]", and usage is zero. Use it for offline
 * development and CI; never surface its output as "AI".
 */
import { createHash } from "node:crypto";
import {
  AgentError,
  type AgentProvider,
  type AgentTurnRequest,
  type AgentTurnResult,
  type PendingToolCall,
  type ToolCallRecord,
  type TranscriptEntry,
  emptyUsage,
  executeToolCalls,
  turnSignal,
} from "./provider.ts";
import type { BuildPlan } from "./plan-schema.ts";

export const FIXTURE_LABEL = "FIXTURE (deterministic rules, not a model)";

const ARCHETYPES = ["drawbridge", "castle", "tower", "wall", "bridge", "house"] as const;
type Archetype = (typeof ARCHETYPES)[number];
const BASE_SIZE: Record<Archetype, { footprintFrac: number; height: number; cost: BuildPlan["costCategory"] }> = {
  castle: { footprintFrac: 0.6, height: 16, cost: "high" },
  tower: { footprintFrac: 0.2, height: 14, cost: "medium" },
  wall: { footprintFrac: 0.8, height: 5, cost: "medium" },
  bridge: { footprintFrac: 0.3, height: 3, cost: "medium" },
  drawbridge: { footprintFrac: 0.15, height: 2, cost: "medium" },
  house: { footprintFrac: 0.25, height: 6, cost: "low" },
};

interface Parsed {
  intent: BuildPlan["intent"];
  archetypes: Archetype[];
  scale: number;
  usesSelection: boolean;
  targetWord: string | null;
  working: boolean;
}

export function parseRequest(text: string): Parsed {
  const t = text.toLowerCase();
  // "bridge" must not match inside "drawbridge": test it against the text with drawbridges removed.
  const withoutDraw = t.replace(/drawbridges?/g, " ");
  const cleaned = ARCHETYPES.filter((a) => new RegExp(`\\b${a}s?\\b`).test(a === "bridge" ? withoutDraw : t));
  let scale = 1;
  const num = /(\d+(?:\.\d+)?)\s*(?:x|times)\s*(?:as\s+)?(?:big|large|tall|bigger|larger)?/.exec(t);
  if (/\btwice as (big|large|tall)|\bdouble\b|\b2x\b/.test(t)) scale = 2;
  else if (/\bhalf (as|the) (big|size|large)|\bhalve\b/.test(t)) scale = 0.5;
  else if (num) scale = Number(num[1]);
  const isDelete = /\b(remove|delete|destroy|demolish)\b/.test(t);
  const isModify = /\b(make it|make them|resize|scale|enlarge|shrink|move it)\b/.test(t) || (scale !== 1 && /\bit\b/.test(t));
  const isCreate = /\b(build|make|create|add|place|put|construct)\b/.test(t);
  const usesSelection = /\bselect(ed|ion)\b|\bthis\b|\bthat\b/.test(t);
  const on = /\b(?:on|near|beside|over|across)\s+(?:the\s+|a\s+)?(?:selected\s+)?([a-z]+)/.exec(t);
  let intent: BuildPlan["intent"] = "clarify";
  if (isDelete) intent = "delete";
  else if (isModify) intent = "modify";
  else if (isCreate && cleaned.length > 0) intent = "create";
  return { intent, archetypes: cleaned, scale, usesSelection, targetWord: on?.[1] ?? null, working: /\bworking\b|\bfunctional\b|\bopens?\b/.test(t) };
}

export class FixtureProvider implements AgentProvider {
  readonly id = "fixture" as const;

  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    const started = Date.now();
    const turn = turnSignal(req.limits);
    const toolCalls: ToolCallRecord[] = [];
    const transcript: TranscriptEntry[] = [{ kind: "request", iteration: 0, body: { label: FIXTURE_LABEL, messages: req.messages } }];
    let callSeq = 0;
    const call = async (name: string, input: unknown): Promise<unknown> => {
      const pending: PendingToolCall = { id: `fx_${++callSeq}`, name, input };
      const [res] = await executeToolCalls([pending], req.tools, {
        allowed: req.allowedPermissions,
        budgetRemaining: req.limits.maxToolCalls - toolCalls.length,
        signal: turn.signal,
        startIndex: toolCalls.length,
        ...(req.onEvent ? { onEvent: req.onEvent } : {}),
      });
      toolCalls.push(res!.record);
      transcript.push({ kind: "tool_result", iteration: 0, body: { name, input, ok: res!.ok, content: res!.content } });
      if (!res!.ok) throw new Error(res!.record.error);
      return res!.record.output;
    };

    try {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      if (!lastUser) throw new AgentError("invalid_request", "fixture", "no user message");
      const parsed = parseRequest(lastUser.text);
      const plan = await this.plan(parsed, call);
      const output = req.output.schema.safeParse(plan);
      if (!output.success) throw new AgentError("output_invalid", "fixture", `fixture plan failed schema: ${output.error.message}`);
      req.onEvent?.({ type: "stop", iteration: 0, reason: "fixture_rules" });
      const id = createHash("sha256").update(JSON.stringify(req.messages)).update(req.context ?? "").digest("hex").slice(0, 16);
      return {
        provider: "fixture",
        model: null,
        output: output.data,
        toolCalls,
        usage: emptyUsage(),
        requestIds: [`fixture:${id}`],
        stopReason: "fixture_rules",
        iterations: 1,
        latencyMs: Date.now() - started,
        transcript,
      };
    } finally {
      turn.dispose();
    }
  }

  private async plan(p: Parsed, call: (name: string, input: unknown) => Promise<unknown>): Promise<BuildPlan> {
    const clarify = (question: string): BuildPlan => ({
      intent: "clarify",
      summary: `[fixture] Need clarification before planning.`,
      affectedEntityIds: [],
      spatialConstraints: [],
      steps: [],
      costCategory: "low",
      clarification: question,
    });
    if (p.intent === "clarify") return clarify("What would you like me to build or change, and where?");

    type Ent = { id: string; kind: string; name: string; position: { x: number; y: number; z: number }; size: { x: number; y: number; z: number } };
    let target: Ent | undefined;
    const steps: BuildPlan["steps"] = [];
    const arg = (name: string, v: unknown) => ({ name, valueJson: JSON.stringify(v) });

    if (p.usesSelection || p.intent === "modify") {
      const r = (await call("inspectWorld", { include: ["selection"] })) as { selection: Array<Ent & { missing?: boolean }> };
      steps.push({ id: "s1", tool: "inspectWorld", args: [arg("include", ["selection"])], dependsOn: [], successCondition: "selection resolved to at least one entity" });
      target = r.selection.find((e) => !e.missing && (!p.targetWord || e.name.toLowerCase().includes(p.targetWord) || e.kind.includes(p.targetWord)));
      target ??= r.selection.find((e) => !e.missing);
    } else if (p.targetWord) {
      const r = (await call("findEntities", { query: p.targetWord, kind: "any", limit: 5 })) as Ent[];
      steps.push({ id: "s1", tool: "findEntities", args: [arg("query", p.targetWord), arg("kind", "any"), arg("limit", 5)], dependsOn: [], successCondition: `an entity matching '${p.targetWord}' exists` });
      target = r[0];
    }
    if (!target) return clarify(p.usesSelection ? "Nothing is selected — which object do you mean?" : "Where should this go?");

    if (p.intent === "delete") {
      await call("proposeChanges", { changes: [{ op: "delete", entityId: target.id, stepId: "s2", summary: `delete ${target.name}` }] });
      steps.push({ id: "s2", tool: "proposeChanges", args: [arg("changes", [{ op: "delete", entityId: target.id }])], dependsOn: ["s1"], successCondition: `${target.id} no longer exists` });
      return { intent: "delete", summary: `[fixture] Delete ${target.name} (${target.id}).`, affectedEntityIds: [target.id], spatialConstraints: [], steps, costCategory: "low", clarification: null };
    }

    if (p.intent === "modify" && target.kind !== "structure") {
      return clarify(`The selection is '${target.name}', not a structure — which structure should I change?`);
    }

    const archetypes: Archetype[] = p.archetypes.length ? p.archetypes : [];
    const cx = target.position.x;
    const cz = target.position.z;
    const half = Math.min(target.size.x, target.size.z) / 2;
    const samples = [
      { x: cx, z: cz },
      { x: cx - half / 2, z: cz },
      { x: cx + half / 2, z: cz },
      { x: cx, z: cz - half / 2 },
      { x: cx, z: cz + half / 2 },
    ];
    const heights = (await call("getTerrainHeight", { points: samples })) as Array<{ x: number; z: number; y: number }>;
    steps.push({ id: "s2", tool: "getTerrainHeight", args: [arg("points", samples)], dependsOn: ["s1"], successCondition: "5 height samples returned" });
    const baseY = Math.min(...heights.map((h) => h.y));
    const topY = Math.max(...heights.map((h) => h.y));

    const created: string[] = [];
    const constraints: BuildPlan["spatialConstraints"] = [];
    let cost: BuildPlan["costCategory"] = "low";
    const rank = { low: 0, medium: 1, high: 2 } as const;
    let stepNo = 3;
    for (const a of archetypes) {
      const spec = BASE_SIZE[a];
      const side = Math.round(Math.min(target.size.x, target.size.z) * spec.footprintFrac * p.scale * 10) / 10;
      const height = Math.round(spec.height * p.scale * 10) / 10;
      const features = a === "castle" ? ["four corner towers", "curtain wall", "gatehouse"] : [];
      if (a === "drawbridge" || (a === "castle" && p.archetypes.includes("drawbridge"))) features.push(p.working ? "working drawbridge (animated, toggled by lever)" : "drawbridge");
      const input = {
        archetype: a,
        description: `${a} on ${target.name}${p.scale !== 1 ? `, scaled x${p.scale}` : ""}`,
        anchor: { x: cx, y: baseY, z: cz },
        footprint: { width: side, depth: side },
        height,
        features,
      };
      const r = (await call("generateStructure", input)) as { draftEntityId: string };
      const sid = `s${stepNo++}`;
      steps.push({ id: sid, tool: "generateStructure", args: Object.entries(input).map(([k, v]) => arg(k, v)), dependsOn: ["s2"], successCondition: `geometry job for ${r.draftEntityId} completes and passes GLB validation` });
      created.push(r.draftEntityId);
      constraints.push(
        { kind: "on_top_of", subjectEntityId: r.draftEntityId, targetEntityId: target.id, value: null, note: `base at y=${baseY} (hill top y=${topY})` },
        { kind: "inside_bounds", subjectEntityId: r.draftEntityId, targetEntityId: target.id, value: side, note: "footprint stays within the hill's footprint" },
        { kind: "align_to_terrain", subjectEntityId: r.draftEntityId, targetEntityId: target.id, value: Math.round((topY - baseY) * 100) / 100, note: "foundation fills the height difference across the footprint" },
      );
      if (p.scale !== 1) constraints.push({ kind: "scale_relative", subjectEntityId: r.draftEntityId, targetEntityId: null, value: p.scale, note: "requested relative scale" });
      if (rank[spec.cost] > rank[cost]) cost = spec.cost;
      // Avoid overlapping existing props sitting on the target.
    }
    if (created.length === 0) return clarify("What kind of structure should I build?");

    const genSteps = steps.filter((s) => s.tool === "generateStructure").map((s) => s.id);
    const changes = created.map((id, i) => ({ op: "create" as const, entityId: id, stepId: genSteps[i]!, summary: `create ${id}` }));
    await call("proposeChanges", { changes });
    steps.push({ id: `s${stepNo}`, tool: "proposeChanges", args: [arg("changes", changes)], dependsOn: genSteps, successCondition: "room accepts the proposal against the current revision" });

    return {
      intent: "create",
      summary: `[fixture] Create ${archetypes.join(" + ")} on ${target.name} (${target.id})${p.scale !== 1 ? ` at ${p.scale}x scale` : ""}.`,
      affectedEntityIds: [target.id, ...created],
      spatialConstraints: constraints,
      steps,
      costCategory: cost,
      clarification: null,
    };
  }
}
