import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { EntityContent } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { SimulatedCrash } from "../src/runtime/errors.js";
import { islandTerrain, makeJob, result, run, sha, tempRoot, treeHashes } from "./helpers.js";

const castleArgs = {
  recipe: { kind: "castle", seed: 7 },
  placement: { position: [20, -30], faceToward: [0, 0] },
  terrain: { descriptor: islandTerrain() },
};

function noTemps(dir: string): void {
  const all = Object.keys(treeHashes(dir));
  expect(all.filter((p) => p.includes(".tmp-"))).toEqual([]);
}

describe("generateStructure + runtime", () => {
  it("builds a placed castle with GLB, LODs, entities, recipe, behaviours and previews", async () => {
    const r = await run(await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 }));
    const res = result(r);
    expect(res.kind).toBe("castle");
    expect(res.placement.entranceFacing[1]).toBeGreaterThan(0.5); // faces the origin (north-east of it is the castle)
    expect(res.placement.foundation.samples).toBeGreaterThan(50);
    expect(res.anchors.entrance).toBeDefined();
    // Every manifest file exists with the declared hash; entity tree validates.
    for (const f of r.output!.files) {
      const b = readFileSync(join(r.jobDir, f.path));
      expect(sha(b)).toBe(f.sha256);
      expect(b.byteLength).toBe(f.bytes);
    }
    const doc = JSON.parse(readFileSync(join(r.jobDir, "out/entities.json"), "utf8"));
    for (const e of doc.entities) expect(EntityContent.safeParse(e).success).toBe(true);
    expect(doc.entities[0].assets.model).toBe(res.files.model.sha256);
    expect(res.files.recipe.sha256).toBe(res.recipeHash);
    expect(readFileSync(join(r.jobDir, "out/preview.png")).subarray(1, 4).toString()).toBe("PNG");
    // Real progress: step lines + monotone progress + final result line.
    expect(r.lines.at(-1)).toMatchObject({ t: "result", status: "ok", exitCode: 0 });
    expect(r.lines.filter((l) => l["t"] === "step").length).toBeGreaterThanOrEqual(6);
    noTemps(r.jobDir);
  });

  it("is deterministic: two runs produce byte-identical outputs", async () => {
    const a = await run(await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 }));
    const b = await run(await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 }));
    expect(a.output!.files).toEqual(b.output!.files);
    expect(treeHashes(join(a.jobDir, "out"))).toEqual(treeHashes(join(b.jobDir, "out")));
    expect(a.output!.result).toEqual(b.output!.result);
  });

  it("resumes after a crash mid-job with the same manifest and no duplicate outputs", async () => {
    const clean = await run(await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 }));
    const dir = await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 });
    await expect(run(dir, { faultAfterStep: "model" })).rejects.toBeInstanceOf(SimulatedCrash);
    expect(existsSync(join(dir, "job-output.json"))).toBe(false);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.order).toEqual(["placement", "model"]);
    // a leftover temp file from the crash is swept
    writeFileSync(join(dir, "out", "model.glb.tmp-123-abc"), "partial");
    const resumed = await run(dir);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.output!.resumedSteps).toEqual(["placement", "model"]);
    expect(resumed.output!.files).toEqual(clean.output!.files);
    const paths = resumed.output!.files.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(Object.keys(treeHashes(join(dir, "out"))).sort()).toEqual(paths.map((p) => p.slice(4)).sort());
    // A third run resumes everything and still reproduces the manifest.
    const again = await run(dir);
    expect(again.output!.resumedSteps).toEqual(["placement", "model", "preview"]);
    expect(again.output!.files).toEqual(clean.output!.files);
  });

  it("recomputes a step whose output was tampered with", async () => {
    const dir = await makeJob({ tool: "generateStructure", args: { recipe: { kind: "tower", seed: 2 }, preview: false }, seed: 2 });
    const first = await run(dir);
    writeFileSync(join(dir, "out", "model.glb"), "tampered");
    const second = await run(dir);
    expect(second.output!.resumedSteps).toEqual(["placement"]);
    expect(second.output!.files).toEqual(first.output!.files);
  });

  it("cancels via the cancel sentinel (exit 5, clean state)", async () => {
    const dir = await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 });
    writeFileSync(join(dir, "cancel"), "");
    const r = await run(dir);
    expect(r.exitCode).toBe(5);
    expect(r.output).toMatchObject({ status: "cancelled", files: [], error: { code: "cancelled", class: "cancelled" } });
    noTemps(dir);
  });

  it("cancels on a signal between steps (exit 5) and the job resumes afterwards", async () => {
    const dir = await makeJob({ tool: "generateStructure", args: castleArgs, seed: 7 });
    let steps = 0;
    const r = await run(dir, {
      cancel: { reason: () => (steps >= 1 ? "SIGTERM" : null) },
      sink: (l) => {
        if (l.includes('"status":"done"')) steps++;
      },
    });
    expect(r.exitCode).toBe(5);
    expect(r.output!.error!.message).toContain("SIGTERM");
    noTemps(dir);
    const resumed = await run(dir);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.output!.resumedSteps).toContain("placement");
  });

  it("reports budget overruns as exit 3 with a typed code", async () => {
    const r = await run(await makeJob({ tool: "generateStructure", args: { recipe: { kind: "castle" } }, limits: { protocol: { maxTrianglesPerAsset: 500 } } }));
    expect(r.exitCode).toBe(3);
    expect(r.output!.error).toMatchObject({ code: "budgetTriangles", class: "budgetExceeded" });
    const heavy = { prototypes: [{ recipe: { kind: "plant", params: { variant: "pine" } } }], area: { kind: "circle", centre: [0, 0], radius: 120 }, count: 20000, minSpacing: 0.6, terrain: { descriptor: islandTerrain() }, preview: { size: 512 } };
    const t = await run(await makeJob({ tool: "scatterInstances", args: heavy, limits: { maxWallMs: 1000, protocol: { maxInstancesPerBatch: 20000 } } }));
    expect(t.exitCode).toBe(3);
    expect(t.output!.error!.code).toBe("budgetTime");
    const files = await run(await makeJob({ tool: "generateStructure", args: { recipe: { kind: "castle" } }, limits: { maxOutputFiles: 2 } }));
    expect(files.exitCode).toBe(3);
    expect(files.output!.error!.code).toBe("budgetFiles");
  });

  it("rejects invalid input with exit 2", async () => {
    const root = tempRoot("inv");
    const bad = join(root, "bad");
    mkdirSync(bad);
    writeFileSync(join(bad, "job-input.json"), "{not json");
    expect((await run(bad)).exitCode).toBe(2);
    const cases = [
      { tool: "generateStructure", args: { recipe: { kind: "castle" }, bogus: 1 } },
      { tool: "noSuchTool", args: {} },
      { tool: "generateStructure", toolVersion: 9, args: { recipe: { kind: "castle" } } },
      { tool: "generateStructure", args: { recipe: { kind: "castle" } }, seed: -1 },
      { tool: "optimiseModel", args: { input: "in/../job-input.json" } },
      { tool: "optimiseModel", args: { input: "/etc/passwd" } },
    ];
    const codes = [];
    for (const c of cases) {
      const r = await run(await makeJob(c as never));
      expect(r.exitCode).toBe(2);
      codes.push(r.output!.error!.code);
    }
    expect(codes).toEqual(["invalidInput", "unknownTool", "toolVersionMismatch", "invalidInput", "invalidInput", "invalidInput"]);
    // A missing job dir: exit 2 without output.
    expect((await run(join(root, "nope"))).exitCode).toBe(2);
    // Recipe problems are tool failures with a hint.
    const unk = await run(await makeJob({ tool: "generateStructure", args: { recipe: { kind: "spaceship" } } }));
    expect(unk.exitCode).toBe(4);
    expect(unk.output!.error!.code).toBe("recipeUnknown");
  });

  it("refuses symlinks / junctions that escape the job directory", async () => {
    const outside = tempRoot("outside");
    writeFileSync(join(outside, "secret.glb"), "glTF-secret");
    const dir = await makeJob({ tool: "optimiseModel", args: { input: "in/link/secret.glb" } });
    mkdirSync(join(dir, "in"), { recursive: true });
    try {
      symlinkSync(outside, join(dir, "in", "link"), "junction");
    } catch {
      return; // platform refuses links: nothing to test
    }
    const r = await run(dir);
    expect(r.exitCode).toBe(2);
    expect(r.output!.error!.code).toBe("pathForbidden");
    // The job directory itself being a link is refused too.
    const root = tempRoot("lnk");
    try {
      symlinkSync(dir, join(root, "jobln"), "junction");
    } catch {
      return;
    }
    expect((await run(join(root, "jobln"))).exitCode).toBe(2);
    expect(readdirSync(outside)).toEqual(["secret.glb"]);
  });
});
