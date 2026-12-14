import { beforeEach, describe, expect, it } from "vitest";
import { createWorldState, type Entity } from "@buildparty/protocol";
import { BranchingError, branchingErrorCopy, highCostEstimateOf } from "./api";
import { askHighCost, highCostStore } from "./highCost";
import { attributionFor, creditsFromServer, creditsStale, loadAttributions, rememberAttribution, setCredits } from "./store";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe("high-cost confirmation store", () => {
  it("resolves with the player's answer and clears", async () => {
    const p = askHighCost({ generations: 3, estimatedUsd: 0.42, alternatives: 3 }, "build a house");
    expect(highCostStore.get()?.estimate.generations).toBe(3);
    highCostStore.get()!.resolve(true);
    await expect(p).resolves.toBe(true);
    expect(highCostStore.get()).toBeNull();
  });

  it("a newer ask cancels the older one", async () => {
    const a = askHighCost({ generations: 1, estimatedUsd: 0.1 }, "a");
    const b = askHighCost({ generations: 2, estimatedUsd: 0.2 }, "b");
    await expect(a).resolves.toBe(false);
    expect(highCostStore.get()?.what).toBe("b");
    highCostStore.get()!.resolve(false);
    await expect(b).resolves.toBe(false);
  });
});

describe("error copy", () => {
  it("names quota limits and keeps the estimate", () => {
    expect(branchingErrorCopy(new BranchingError(429, "rateLimited", "Daily limit", { reason: "forksPerDay", limit: 5 }))).toBe("You've reached today's limit of 5 forks. It resets within a day.");
    const e402 = new BranchingError(402, "highCostConfirmationRequired", "confirm", { estimate: { generations: 3, estimatedUsd: 1.5, alternatives: 3 } });
    expect(highCostEstimateOf(e402)).toMatchObject({ generations: 3, estimatedUsd: 1.5, alternatives: 3 });
    expect(branchingErrorCopy(e402)).toContain("3 generations");
    expect(branchingErrorCopy(new BranchingError(403, "forbidden", ""))).toBe("Your role here can't do that. Ask the owner.");
    expect(branchingErrorCopy(new BranchingError(null, "offline", "x"))).toContain("offline");
    expect(highCostEstimateOf(new BranchingError(400, "invalidRequest", "x"))).toBeNull();
  });
});

describe("restore is owner-only", () => {
  it("explains the 403 without blaming the request", () => {
    expect(branchingErrorCopy(new BranchingError(403, "restoreOwnerOnly", "Only the owner can restore."))).toMatch(/^Only the world's owner can restore/);
  });
});

describe("import attribution", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = new MemStorage();
  });

  it("credits an imported root and its parts", () => {
    const base = { group: null, type: "prop", transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, bounds: { min: [0, 0, 0], max: [1, 1, 1] }, tags: [], material: { baseColour: "#CCCCCC", roughness: 0.8, metalness: 0, opacity: 1 }, assets: {}, collision: { shape: { kind: "box" }, mode: "solid", friction: 0.6 }, behaviours: [], anchors: {} };
    const ents = [
      { ...base, id: "ent_root", parent: null, name: "Tower" },
      { ...base, id: "ent_part", parent: "ent_root", name: "Roof" },
      { ...base, id: "ent_other", parent: null, name: "Tree" },
    ] as unknown as Entity[];
    const state = createWorldState({ worldId: "wld_x", entities: ents });
    // The server's per-entity rows (descendants included); the newest row for an entity wins.
    const rows = [
      { entityId: "ent_root", importId: "imp_0", sourceWorldId: null, sourceReleaseId: "rel_1", sourceTitle: "Old", sourceRevision: 1, importedBy: null, at: "2026-01-01T00:00:00Z" },
      { entityId: "ent_root", importId: "imp_1", sourceWorldId: "wld_src", sourceReleaseId: null, sourceTitle: "Castle", sourceRevision: 3, importedBy: { userId: "u1", displayName: "Maya" }, at: "2026-01-02T00:00:00Z" },
    ];
    setCredits("wld_x", "brn_main", 5, creditsFromServer(rows));
    const list = loadAttributions("wld_x");
    expect(Object.keys(list)).toEqual(["ent_root"]);
    expect(attributionFor(list, state, "ent_part")).toMatchObject({ title: "Castle", importedBy: "Maya", importId: "imp_1" });
    expect(attributionFor(list, state, "ent_other")).toBeNull();
    expect(creditsStale("wld_x", "brn_main", 5)).toBe(false);
    expect(creditsStale("wld_x", "brn_main", 6, Date.now() + 5000)).toBe(true);
    expect(creditsStale("wld_x", "brn_other", 5)).toBe(true);
    rememberAttribution("wld_x", ["ent_other"], { importId: "imp_2", title: null, importedBy: null, sourceWorldId: null, sourceReleaseId: "rel_2", at: 1 });
    expect(attributionFor(loadAttributions("wld_x"), state, "ent_other")?.importId).toBe("imp_2");
  });
});
