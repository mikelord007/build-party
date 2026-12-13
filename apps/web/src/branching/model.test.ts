import { describe, expect, it } from "vitest";
import type { AlternativeSetDto, AlternativeVariantDto, CompareDto } from "@buildparty/protocol";
import { angleDelta, compareItems, compareSummary, easeInOut, framingFor, openSets, playLink, publishBody, publishProblems, setProgress, tileOf, CAMERA } from "./model";

function variant(index: number, status: AlternativeVariantDto["status"], extra: Partial<AlternativeVariantDto> = {}): AlternativeVariantDto {
  return { index, label: ["classic", "gothic", "japanese"][index] ?? "v", style: null, status, workerJobId: "j", outputDir: "o", seed: 1, rootId: null, recipe: { kind: "house", params: {}, hash: null }, modelHash: null, entitiesHash: null, thumbnail: null, stats: null, sandbox: null, ms: null, error: null, ...extra };
}

function set(status: AlternativeSetDto["status"], createdAt: string, variants: AlternativeVariantDto[] = []): AlternativeSetDto {
  return { setId: `set_${createdAt}`, worldId: "w", branchId: "main", kind: "house", status, baseRevision: 3, target: { position: [0, 0, 0], yawDeg: 0 }, provider: "local", fanout: { mode: "local-parallel", templateId: null, sandboxes: 3, totalMs: null, timings: {} }, variants, chosen: null, createdAt };
}

describe("alternatives", () => {
  it("keeps running and ready sets, newest first", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    const sets = [set("ready", "2026-12-14T11:00:00Z"), set("chosen", "2026-12-14T11:30:00Z"), set("running", "2026-12-14T11:50:00Z"), set("ready", "2026-12-13T01:00:00Z")];
    expect(openSets(sets, now).map((s) => s.status)).toEqual(["running", "ready"]);
  });

  it("describes tiles honestly", () => {
    expect(tileOf(variant(1, "ready", { stats: { entities: 4, triangles: 1200, glbBytes: 10 } }))).toMatchObject({ letter: "B", name: "Gothic", state: "ready", fact: "1,200 triangles" });
    expect(tileOf(variant(0, "pending"))).toMatchObject({ letter: "A", state: "building" });
    expect(tileOf(variant(2, "failed")).state).toBe("failed");
  });

  it("counts progress", () => {
    expect(setProgress(set("running", "x", [variant(0, "ready"), variant(1, "running"), variant(2, "failed")]))).toEqual({ ready: 1, failed: 1, total: 3 });
  });
});

describe("compare", () => {
  const c: CompareDto = {
    from: { revision: 1, revisionId: "a" },
    to: { revision: 4, revisionId: "b" },
    entities: { added: [{ id: "e1", name: "Tower", type: "block" }], removed: [{ id: "e2", name: "Hut", type: "block" }], changed: [{ id: "e3", name: "Wall", type: "block", groups: ["transform"] }], counts: { added: 1, removed: 1, changed: 1, unchanged: 5 } },
    terrain: { descriptorChanged: false, editsFrom: 0, editsTo: 2, heightsChanged: true },
    environment: { changed: false, fields: [] },
    rules: { changed: false, fields: [] },
  };
  it("lists changes", () => {
    expect(compareItems(c).map((i) => `${i.change}:${i.name}:${i.detail}`)).toEqual(["added:Tower:Added", "removed:Hut:Removed", "changed:Wall:Changed transform"]);
  });
  it("summarises", () => {
    expect(compareSummary(c)).toBe("1 added, 1 removed, 1 changed · terrain changed");
  });
});

describe("publish", () => {
  it("validates the form", () => {
    expect(publishProblems({ title: " ", description: "", visibility: "link", remix: true })).toEqual(["Give it a title."]);
    expect(publishProblems({ title: "Castle", description: "", visibility: "link", remix: true })).toEqual([]);
  });
  it("never allows remixing a private game", () => {
    expect(publishBody({ title: " Castle ", description: "x", visibility: "private", remix: true })).toEqual({ title: "Castle", description: "x", visibility: "private", remixAllowed: false });
    expect(publishBody({ title: "Castle", description: "", visibility: "public", remix: true }).remixAllowed).toBe(true);
  });
  it("builds play links", () => {
    expect(playLink("https://x.test/", "rel_1")).toBe("https://x.test/play/rel_1");
  });
});

describe("camera framing", () => {
  it("faces the box and stays inside the camera limits", () => {
    const f = framingFor({ min: [9, 0, -1], max: [11, 4, 1] }, [0, 1, 0]);
    expect(f.yawDeg).toBeCloseTo(90, 0);
    expect(f.distance).toBeGreaterThanOrEqual(CAMERA.minDistance);
    expect(f.distance).toBeLessThanOrEqual(CAMERA.maxDistance);
    expect(f.pitchDeg).toBeGreaterThanOrEqual(CAMERA.minPitch);
    expect(f.pitchDeg).toBeLessThanOrEqual(CAMERA.maxPitch);
  });
  it("pulls back further for bigger things", () => {
    const small = framingFor({ min: [0, 0, 9], max: [1, 1, 10] }, [0, 1, 0]);
    const big = framingFor({ min: [-20, 0, 30], max: [20, 20, 60] }, [0, 1, 0]);
    expect(big.distance).toBeGreaterThan(small.distance);
  });
  it("turns the short way and eases", () => {
    expect(angleDelta(170, -170)).toBe(20);
    expect(angleDelta(-170, 170)).toBe(-20);
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBeCloseTo(0.5);
  });
});
