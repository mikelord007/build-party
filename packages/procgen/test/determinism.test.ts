import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { build, buildToGlb, contentHashSync } from "../src/index.js";
import { allExamples } from "./helpers.js";

/**
 * Golden GLB hashes. If a deliberate design change alters bytes, re-pin these (and say so in the
 * change description): they guard against accidental non-determinism and silent drift.
 * Re-pinned for generator 0.2.0 (distinct LOD levels): LOD0 geometry is unchanged; the bytes differ only
 * in sset.generator and the embedded stats.lodTriangles.
 */
const GOLDEN: Record<string, string> = {
  "castle/classic": "sha256:5a2b806e086e94e0db4bcea910d1ce0aa0b6413db809e3b4e4dd8290f4aa153f",
  "creature/dragon": "sha256:df8e53f55f88f4a335d3c1c33dbe7f994314fb448f3e45d07ba11aad41ca4436",
  "vehicle/kart": "sha256:eef770cc1d81154e823ed149db4ea055830c16aeb9ff253f9de39ba731971863",
  "race-track/circuit": "sha256:9113a90535109f0992ee25fa0baa987ccb4fa16774199ab47615ec08413f49e3",
  "scatter/forest": "sha256:05e16183d82e24f39dfc1c777311d5b9cae4182393c424787a557b7b4e23dbfa",
  "avatar/bean": "sha256:96af9a8c2a4b5c5d389bff0bc2f650244e5cfd7ab09331a77e02ad672d7c1803",
};

describe("determinism", () => {
  it("identical recipes give identical bytes for every example", () => {
    for (const e of allExamples()) {
      const a = buildToGlb({ kind: e.kind, seed: 11, params: e.params }).glb;
      const b = buildToGlb({ kind: e.kind, seed: 11, params: e.params }).glb;
      expect(contentHashSync(a), `${e.kind}/${e.name}`).toBe(contentHashSync(b));
    }
  });

  it("GLB bytes do not depend on the root id or placement", () => {
    const a = buildToGlb({ kind: "castle", seed: 2, params: {} }, { rootId: "a" }).glb;
    const b = buildToGlb({ kind: "castle", seed: 2, params: {} }, { rootId: "zz-top", position: [10, 0, 5] }).glb;
    expect(contentHashSync(a)).toBe(contentHashSync(b));
  });

  it("different seeds give different results", () => {
    const a = build({ kind: "scatter", seed: 1, params: {} });
    const b = build({ kind: "scatter", seed: 2, params: {} });
    expect(a.recipeHash).not.toBe(b.recipeHash);
    expect(Array.from(a.instances[0]!.transforms.slice(0, 8))).not.toEqual(Array.from(b.instances[0]!.transforms.slice(0, 8)));
  });

  it("matches golden hashes", () => {
    const actual: Record<string, string> = {};
    for (const key of Object.keys(GOLDEN)) {
      const [kind, name] = key.split("/") as [string, string];
      const ex = allExamples().find((e) => e.kind === kind && e.name === name)!;
      actual[key] = contentHashSync(buildToGlb({ kind, seed: 1, params: ex.params }).glb);
    }
    expect(actual).toEqual(GOLDEN);
  });
});

describe("source purity", () => {
  // Transcendental Math functions are not bit-identical across JS engines; generation uses dmath.
  const FORBIDDEN = /Math\.(sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|exp|expm1|log|log2|log10|log1p|pow|cbrt|hypot)\b/;
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".ts") ? [join(dir, f)] : []));
  it("generation code avoids engine-dependent Math functions", () => {
    const root = join(__dirname, "..", "src");
    const offenders: string[] = [];
    for (const f of files(root)) {
      if (f.includes(`${join("src", "preview")}`)) continue; // previews are not hashed
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((l, i) => {
        if (FORBIDDEN.test(l) && !/^(\*|\/\/|\/\*)/.test(l.trim())) offenders.push(`${f}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
  it("does not import Node or DOM APIs", () => {
    const root = join(__dirname, "..", "src");
    for (const f of files(root)) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/from "node:|require\(|\bdocument\.|\bwindow\./);
    }
  });
});
