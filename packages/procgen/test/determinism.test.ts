import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { build, buildToGlb, contentHashSync } from "../src/index.js";
import { allExamples } from "./helpers.js";

/**
 * Golden GLB hashes. If a deliberate design change alters bytes, re-pin these (and say so in the
 * change description): they guard against accidental non-determinism and silent drift.
 */
const GOLDEN: Record<string, string> = {
  "castle/classic": "sha256:96e55d86d08fc4eb286c0e1f0240efd5a29d76d2fc055b27336098c02237383e",
  "creature/dragon": "sha256:e34eae9dd93777905adc0b27afda4d0f10817d50f61beff38f10f5d687946f42",
  "vehicle/kart": "sha256:355ee9e637fba06ddf44ad6ea04cea6d2324aaa82689352d63710f4a24814227",
  "race-track/circuit": "sha256:3283ddeefb32cdc021ebc859a5b6bae9f6c17d4aed90416ea702f43ff3ec8950",
  "scatter/forest": "sha256:1b8d1839e6a08673337d827847c40ebb81013478b223741b5faab95556ab69b6",
  "avatar/bean": "sha256:c02cbe6edc671cf613d1079fe4e4754ba37e5d6efd54f925c9466fb31a0611d3",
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
