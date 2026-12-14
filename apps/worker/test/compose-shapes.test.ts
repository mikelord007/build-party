import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shapesRecipe } from "@buildparty/procgen";
import { EntityContent } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { flatTerrain, result, runTool } from "./helpers.js";

/**
 * Objects to model: the recipe's own examples, plus (optionally) planner outputs saved by
 * `apps/server/scripts/plan-live.ts --save <dir>` (composeShapes argsJson files) when
 * BP_SHAPES_DIR points at that directory.
 */
function cases(): Array<{ name: string; parts: unknown[]; scale?: number }> {
  const out: Array<{ name: string; parts: unknown[]; scale?: number }> = Object.entries(shapesRecipe.examples).map(([k, v]) => ({ name: String((v as { name?: string }).name ?? k), parts: (v as { parts: unknown[] }).parts }));
  const dir = process.env["BP_SHAPES_DIR"];
  if (dir) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const a = JSON.parse(readFileSync(join(dir, f), "utf8")) as { name: string; parts: unknown[]; scale?: number };
      out.push({ name: a.name, parts: a.parts, ...(a.scale !== undefined ? { scale: a.scale } : {}) });
    }
  }
  return out;
}

describe("composeShapes", () => {
  it.each(cases().map((c) => [c.name, c] as const))("models %s from primitives into a valid placed GLB", async (_n, c) => {
    const r = await runTool("composeShapes", { name: c.name, parts: c.parts, ...(c.scale !== undefined ? { scale: c.scale } : {}), terrain: { descriptor: flatTerrain() }, placement: { position: [3, 4] } });
    const res = result(r);
    expect(res.kind).toBe("shapes");
    expect(res.placement?.approach ?? null).toBeNull();
    // Grounded: the object stands on the placed ground height.
    expect(res.bounds.local.min[1]).toBeCloseTo(0, 2);
    expect(res.stats.lodTriangles.length).toBeGreaterThanOrEqual(2);
    expect(res.files.collision.length).toBe(1);
    const files: Record<string, Uint8Array> = {};
    for (const f of r.output!.files) files[`in/${f.path.slice(4)}`] = readFileSync(join(r.jobDir, f.path));
    const v = result(await runTool("validateAsset", { glb: "in/model.glb", entities: "in/entities.json" }, {}, files));
    expect(v.findings.filter((f: { severity: string }) => f.severity === "error")).toEqual([]);
    expect(v.ok).toBe(true);
    const doc = JSON.parse(readFileSync(join(r.jobDir, res.files.entities.path), "utf8"));
    expect(doc.entities.length).toBe(1);
    expect(EntityContent.safeParse(doc.entities[0]).success).toBe(true);
    expect(doc.entities[0].collision.shape.kind).toBe("meshProxy");
    // eslint-disable-next-line no-console
    console.log(`${c.name}: ${c.parts.length} parts, ${res.stats.triangles} tris (LODs ${res.stats.lodTriangles.join("/")}), local bounds ${JSON.stringify(res.bounds.local)}, glb ${res.stats.glbBytes} B`);
  });

  it("rejects bad part lists with a typed error", async () => {
    const tooBig = await runTool("composeShapes", { name: "Huge", parts: [{ shape: "box", size: [20, 1, 1], at: [-15, 0, 0], color: "#ff0000" }, { shape: "box", size: [20, 1, 1], at: [15, 0, 0], color: "#ff0000" }] });
    expect(tooBig.exitCode).not.toBe(0);
    expect(JSON.stringify(tooBig.output?.error ?? {})).toMatch(/40 m/);
    const badShape = await runTool("composeShapes", { name: "X", parts: [{ shape: "pyramidz", size: [1, 1, 1], color: "#ff0000" }] });
    expect(badShape.exitCode).not.toBe(0);
  });
});
