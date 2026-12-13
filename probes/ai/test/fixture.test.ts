import { describe, expect, it } from "vitest";
import { FixtureProvider, parseRequest } from "../src/fixture.ts";
import { BuildPlan, SYSTEM_PROMPT, buildTools, sampleWorld, worldContextText, type StubLog } from "../src/plan-schema.ts";
import type { AgentTurnRequest } from "../src/provider.ts";

function req(text: string, log?: StubLog): AgentTurnRequest<BuildPlan> {
  const world = sampleWorld();
  return {
    system: SYSTEM_PROMPT,
    context: worldContextText(world),
    messages: [{ role: "user", text }],
    tools: buildTools(world, log),
    allowedPermissions: ["read", "generate", "propose"],
    output: { name: "build_plan", schema: BuildPlan },
    limits: { maxToolCalls: 10, maxOutputTokens: 1, maxIterations: 1, deadlineAt: Date.now() + 5000 },
  };
}

describe("fixture provider (deterministic, not a model)", () => {
  it("plans a castle on the selected hill through the real tool executors", async () => {
    const log: StubLog = { generated: [], proposals: [] };
    const r = await new FixtureProvider().run(req("Build a castle on the selected hill", log));
    expect(r.provider).toBe("fixture");
    expect(r.model).toBeNull();
    expect(r.usage.requests).toBe(0);
    expect(r.output.intent).toBe("create");
    expect(r.output.summary.startsWith("[fixture]")).toBe(true);
    expect(r.output.affectedEntityIds).toContain("hill_01");
    expect(r.toolCalls.map((c) => c.name)).toEqual(["inspectWorld", "getTerrainHeight", "generateStructure", "proposeChanges"]);
    expect(log.generated).toEqual([{ archetype: "castle", jobId: "job_1" }]);
    expect(r.output.costCategory).toBe("high");
  });

  it("is deterministic", async () => {
    const a = await new FixtureProvider().run(req("Build a castle on the selected hill"));
    const b = await new FixtureProvider().run(req("Build a castle on the selected hill"));
    expect(a.output).toEqual(b.output);
    expect(a.requestIds).toEqual(b.requestIds);
  });

  it("parses scale, drawbridge vs bridge, and modify intent", () => {
    expect(parseRequest("make it twice as big and add a working drawbridge")).toMatchObject({ intent: "modify", scale: 2, archetypes: ["drawbridge"], working: true });
    expect(parseRequest("build a bridge across the river")).toMatchObject({ intent: "create", archetypes: ["bridge"], targetWord: "river" });
  });

  it("asks for clarification when the selection is not a structure", async () => {
    const r = await new FixtureProvider().run(req("make it twice as big and add a working drawbridge"));
    expect(r.output.intent).toBe("clarify");
    expect(r.output.clarification).toMatch(/not a structure/);
  });

  it("respects permissions: a read-only agent cannot generate", async () => {
    const log: StubLog = { generated: [], proposals: [] };
    const request = { ...req("Build a castle on the selected hill", log), allowedPermissions: ["read" as const] };
    await expect(new FixtureProvider().run(request)).rejects.toThrow(/requires permission 'generate'/);
    expect(log.generated).toHaveLength(0);
  });
});
