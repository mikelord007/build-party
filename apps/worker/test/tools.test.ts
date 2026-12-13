import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkGlb, glbBudgetsFromLimits } from "@buildparty/procgen";
import { DEFAULT_LIMITS, EntityContent } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { flatTerrain, islandTerrain, makeJob, messyGlb, patchGlb, result, run, runTool, sha, smallGlb } from "./helpers.js";

describe("scatterInstances", () => {
  it("scatters on real terrain, keeps corridors / keep-outs clear and explains rejections", async () => {
    const corridor = { from: [0, 0] as [number, number], to: [0, 40] as [number, number], halfWidth: 4 };
    const r = await runTool("scatterInstances", {
      prototypes: [{ recipe: { kind: "plant", params: { variant: "pine" } }, weight: 3 }, { recipe: { kind: "plant", params: { variant: "oak" } } }],
      area: { kind: "circle", centre: [0, 20], radius: 45 },
      count: 300,
      minSpacing: 3,
      keepOut: [{ kind: "circle", centre: [25, 20], radius: 8 }],
      corridors: [corridor],
      terrain: { descriptor: islandTerrain() },
      preview: { size: 192 },
    }, { seed: 11 });
    const res = result(r);
    expect(res.placed).toBeGreaterThan(50);
    expect(res.placed).toBeLessThanOrEqual(300);
    expect(res.rejected.reasons.corridor).toBeGreaterThan(0);
    expect(res.rejected.reasons.keepOut).toBeGreaterThan(0);
    expect(res.explanation).toMatch(/placed/);
    expect(res.batches.length).toBe(2);
    let n = 0;
    for (const b of res.batches) {
      const doc = JSON.parse(readFileSync(join(r.jobDir, b.instances.path), "utf8"));
      expect(doc.model).toBe(b.model.sha256);
      for (const [x, y, z] of doc.items as number[][]) {
        n++;
        // outside the corridor strip (x within halfWidth while 0<=z<=40)
        expect(Math.abs(x!) > corridor.halfWidth - 0.01 || z! < -0.5 || z! > 40.5).toBe(true);
        expect(Math.hypot(x! - 25, z! - 20)).toBeGreaterThan(8);
        expect(y!).toBeGreaterThan(0); // above water
      }
    }
    expect(n).toBe(res.placed);
    const ents = JSON.parse(readFileSync(join(r.jobDir, res.entities.path), "utf8"));
    for (const e of ents.entities) expect(EntityContent.safeParse(e).success).toBe(true);
    expect(res.preview).not.toBeNull();
  });

  it("reports capacity limits and rejects over-budget batches", async () => {
    const small = result(await runTool("scatterInstances", { prototypes: [{ recipe: { kind: "rock" } }], area: { kind: "circle", centre: [0, 0], radius: 5 }, count: 500, minSpacing: 2, terrain: { descriptor: flatTerrain() } }));
    expect(small.capacityLimited).toBe(true);
    expect(small.placed).toBeLessThan(500);
    const over = await runTool("scatterInstances", { prototypes: [{ recipe: { kind: "rock" } }], area: { kind: "circle", centre: [0, 0], radius: 40 }, count: 3000, minSpacing: 1 });
    expect(over.exitCode).toBe(3);
    expect(over.output!.error!.code).toBe("budgetInstances");
  });
});

describe("composePrefab", () => {
  it("groups prefabs with relative transforms and verifies gaps by bounds maths", async () => {
    const parts = [
      { key: "left", prefab: "tower", position: [-12, 0, 0] },
      { key: "right", prefab: "tower", position: [12, 0, 0] },
      { key: "gate", recipe: { kind: "gate" }, position: [0, 0, 0] },
    ];
    const okRun = await runTool("composePrefab", { name: "Gatehouse", parts, gaps: [{ a: "left", b: "gate", minGap: 1 }, { a: "gate", b: "right", minGap: 1 }], terrain: { descriptor: flatTerrain() }, placement: { position: [5, 5] } });
    const ok = result(okRun);
    expect(ok.ok).toBe(true);
    for (const g of ok.gaps) {
      expect(g.axis).toBe("x");
      expect(g.gap).toBeGreaterThanOrEqual(1);
      expect(g.overlapOnOtherAxis).toBe(true);
    }
    const doc = JSON.parse(readFileSync(join(okRun.jobDir, ok.files.entities.path), "utf8"));
    for (const e of doc.entities) expect(EntityContent.safeParse(e).success).toBe(true);
    expect(doc.entities[0]).toMatchObject({ id: ok.rootId, type: "group", parent: null });
    expect(doc.entities.filter((e: any) => e.parent === ok.rootId).length).toBe(3);
    expect(ok.entityCount).toBeGreaterThan(3);
    const bad = await runTool("composePrefab", { name: "Squashed", parts: [{ key: "a", prefab: "tower" }, { key: "b", prefab: "tower", position: [2, 0, 0] }], gaps: [{ a: "a", b: "b", minGap: 3 }] });
    expect(bad.exitCode).toBe(4);
    expect(bad.output!.error!.code).toBe("gapViolation");
    expect((bad.output!.error!.details as any).gaps[0].gap).toBeLessThan(3);
    const unknown = await runTool("composePrefab", { name: "X", parts: [{ key: "a", prefab: "no-such-prefab" }] });
    expect(unknown.output!.error!.code).toBe("prefabUnknown");
  });
});

describe("optimiseModel", () => {
  it("round-trips a messy GLB (wrong scale, off-centre pivot, too many triangles) into budget", async () => {
    const input = messyGlb();
    const r = await runTool("optimiseModel", { input: "in/messy.glb", triangleBudget: 1500, name: "Blob" }, {}, { "in/messy.glb": input });
    const res = result(r);
    expect(res.before.triangles).toBeGreaterThan(9000);
    expect(res.transform.unitsGuess).toBe("cm");
    expect(res.after.triangles).toBeLessThanOrEqual(1500);
    expect(res.after.triangles).toBeGreaterThan(200);
    expect(res.decimation.method).toBe("vertex-clustering");
    const b = res.after.bounds;
    expect(b.min[1]).toBeCloseTo(0, 3); // base on the ground
    expect(Math.abs(b.min[0] + b.max[0])).toBeLessThan(0.01); // centred
    expect(Math.abs(b.min[2] + b.max[2])).toBeLessThan(0.01);
    expect(b.max[1] - b.min[1]).toBeCloseTo(3, 1); // 300 cm -> 3 m
    expect(res.collision.kind).toBe("convex");
    expect(res.collision.file).not.toBeNull();
    const out = readFileSync(join(r.jobDir, res.files.model.path));
    expect(checkGlb(out, glbBudgetsFromLimits(DEFAULT_LIMITS)).ok).toBe(true);
    const ent = JSON.parse(readFileSync(join(r.jobDir, res.files.entities.path), "utf8")).entities[0];
    expect(EntityContent.safeParse(ent).success).toBe(true);
    expect(ent.collision.shape).toEqual({ kind: "meshProxy", mesh: res.collision.file.sha256 });
    // deterministic
    const again = result(await runTool("optimiseModel", { input: "in/messy.glb", triangleBudget: 1500, name: "Blob" }, {}, { "in/messy.glb": input }));
    expect(again.files.model.sha256).toBe(res.files.model.sha256);
  });

  it("targets a height and up-axis, and builds box proxies", async () => {
    const res = result(await runTool("optimiseModel", { input: "in/a.glb", targetHeight: 2, upAxis: "z", collision: "box", preview: false }, {}, { "in/a.glb": smallGlb() }));
    expect(res.after.bounds.max[1] - res.after.bounds.min[1]).toBeCloseTo(2, 2);
    expect(res.transform.upAxisConverted).toBe(true);
    expect(res.collision).toMatchObject({ kind: "box", file: null });
  });

  it("rejects hostile GLBs with typed errors", async () => {
    const good = smallGlb();
    const cases: [string, Uint8Array, number, string, Record<string, unknown>?][] = [
      ["truncated", good.subarray(0, Math.floor(good.byteLength / 2)), 4, "glbTruncated"],
      ["external uri", patchGlb(good, (j) => { j.buffers[0].uri = "https://example.invalid/steal.bin"; }), 4, "glbExternalUri"],
      ["oob accessor", patchGlb(good, (j) => { j.accessors[0].count = 10_000_000; }), 4, "glbAccessorOutOfBounds"],
      ["bad index", patchGlb(good, (j) => { j.bufferViews[0].byteOffset = 1 << 30; }), 4, "glbAccessorOutOfBounds"],
      ["not a glb", new TextEncoder().encode("hello world, definitely not a model"), 4, "glbInvalid"],
      ["oversize", messyGlb(), 3, "glbTooLarge", { maxInputBytes: 64 * 1024 }],
      ["unsupported ext", patchGlb(good, (j) => { j.extensionsUsed = ["KHR_draco_mesh_compression"]; j.extensionsRequired = ["KHR_draco_mesh_compression"]; }), 4, "glbUnsupported"],
    ];
    for (const [name, bytes, exit, code, limits] of cases) {
      const r = await runTool("optimiseModel", { input: "in/x.glb" }, limits ? { limits } : {}, { "in/x.glb": bytes });
      expect([name, r.exitCode, r.output!.error!.code]).toEqual([name, exit, code]);
    }
  });

  it("rejects over-limit textures", async () => {
    // 2048x2048 PNG header in an embedded image (only the header is inspected).
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 8, 0, 0, 0, 8, 0, 8, 6, 0, 0, 0]);
    const glb = patchGlb(smallGlb(), (j) => {
      j.images = [{ uri: `data:image/png;base64,${Buffer.from(png).toString("base64")}`, mimeType: "image/png" }];
      j.textures = [{ source: 0 }];
    });
    const r = await runTool("optimiseModel", { input: "in/t.glb" }, {}, { "in/t.glb": glb });
    expect(r.exitCode).toBe(4);
    expect(r.output!.error!.code).toBe("textureTooLarge");
  });
});

describe("validateAsset / renderPreview", () => {
  it("validates a generated structure and flags broken trees", async () => {
    const gen = await run(await makeJob({ tool: "generateStructure", args: { recipe: { kind: "house" }, preview: false } }));
    const files: Record<string, Uint8Array> = {};
    for (const f of gen.output!.files) files[`in/${f.path.slice(4)}`] = readFileSync(join(gen.jobDir, f.path));
    const ok = result(await runTool("validateAsset", { glb: "in/model.glb", entities: "in/entities.json" }, {}, files));
    expect(ok.ok).toBe(true);
    expect(ok.findings.filter((f: any) => f.code === "referenceMissing")).toEqual([]);
    const ents = JSON.parse(new TextDecoder().decode(files["in/entities.json"]));
    ents.entities[1].parent = ents.entities[1].id; // self-parent
    ents.entities.push({ ...ents.entities[0] }); // duplicate id
    const bad = result(await runTool("validateAsset", { entities: "in/e.json", budgets: {} }, {}, { "in/e.json": JSON.stringify(ents) }));
    expect(bad.ok).toBe(false);
    expect(bad.findings.map((f: any) => f.code)).toEqual(expect.arrayContaining(["entityInvalid", "entityDuplicateId"]));
    const tight = result(await runTool("validateAsset", { glb: "in/model.glb", budgets: { maxTriangles: 10 } }, {}, files));
    expect(tight.findings.some((f: any) => f.code === "budgetTriangles")).toBe(true);
  });

  it("renders iso and plan PNGs over terrain", async () => {
    const r = await runTool("renderPreview", { items: [{ recipe: { kind: "house" }, position: [0, 2, 0] }, { glb: "in/b.glb", position: [6, 2, 0], scale: 2 }], inlineTerrain: { descriptor: flatTerrain() }, size: 128 }, {}, { "in/b.glb": smallGlb() });
    const res = result(r);
    expect(res.images.map((i: any) => i.name)).toEqual(["iso", "plan"]);
    for (const i of res.images) {
      const b = readFileSync(join(r.jobDir, i.file.path));
      expect(sha(b)).toBe(i.file.sha256);
      expect(b.readUInt32BE(16)).toBe(128);
    }
    expect(res.terrainIncluded).toBe(true);
  });
});
