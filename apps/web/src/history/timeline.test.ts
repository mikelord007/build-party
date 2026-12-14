import { describe, expect, it } from "vitest";
import type { SaveDto } from "@buildparty/protocol";
import type { RevisionRow } from "../branching/api";
import { authorLine, buildTimeline, viaAgentOf, collapseSmall, dayLabel, filterTimeline, groupByDay, playerLabel, suggestSaveName } from "./timeline";

const T0 = Date.parse("2026-12-14T12:00:00Z");

function rev(n: number, opts: { label?: string; user?: string; at?: number; thumb?: string } = {}): RevisionRow {
  return {
    revision: n,
    revisionId: `rev_${n}`,
    manifestHash: `sha256:${"0".repeat(64)}`,
    label: opts.label ?? `Change ${n}`,
    author: opts.user === undefined ? { userId: "u_me", displayName: "Maya", colour: "#fff" } : opts.user === "" ? null : { userId: opts.user, displayName: opts.user.toUpperCase(), colour: "#000" },
    operationIds: [],
    createdAt: new Date(opts.at ?? T0 + n * 1000).toISOString(),
    thumbnail: opts.thumb ? { hash: "sha256:x", url: opts.thumb } : null,
  };
}

function save(revision: number, label: string, kind: SaveDto["kind"] = "named_save"): SaveDto {
  return {
    saveId: `s_${revision}_${label}`,
    worldId: "w",
    branchId: "main",
    revision,
    revisionId: `rev_${revision}`,
    manifestHash: "h",
    label,
    note: null,
    kind,
    author: { userId: "u_me", displayName: "Maya" },
    thumbnail: { hash: "sha256:t", url: `/thumb/${revision}` },
    provider: "local",
    createdAt: new Date(T0).toISOString(),
    timings: null,
  };
}

describe("buildTimeline", () => {
  it("orders newest first, merges named saves and marks the head", () => {
    const rows = buildTimeline([rev(1, { label: "" }), rev(3), rev(2)], [save(2, "Before the moat"), save(2, "auto", "checkpoint")], 3);
    expect(rows.map((r) => r.revision)).toEqual([3, 2, 1]);
    expect(rows[0]!.isHead).toBe(true);
    expect(rows[1]!.title).toBe("Before the moat");
    expect(rows[1]!.summary).toBe("Change 2");
    expect(rows[1]!.saves).toHaveLength(2);
    expect(rows[1]!.thumbnail).toBe("/thumb/2");
    expect(rows[2]!.title).toBe("World created");
  });

  it("prefers the revision's own thumbnail", () => {
    const rows = buildTimeline([rev(2, { thumb: "/own" })], [save(2, "Named")], 2);
    expect(rows[0]!.thumbnail).toBe("/own");
  });

  it("ignores saves for revisions not loaded yet", () => {
    const rows = buildTimeline([rev(5)], [save(1, "Old")], 5);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.named).toBeNull();
  });
});

describe("collapseSmall", () => {
  it("folds consecutive small changes by the same author within the window", () => {
    const rows = buildTimeline([rev(10), rev(9), rev(8), rev(7), rev(6, { user: "u_b" }), rev(1)], [], 10);
    const out = collapseSmall(rows);
    // 10 is head (never folds); 9,8,7 fold; 6 is another author; 1 never folds.
    expect(out.map((r) => r.revision)).toEqual([10, 9, 6, 1]);
    expect(out[1]!.folded.map((r) => r.revision)).toEqual([9, 8, 7]);
  });

  it("does not fold across named saves or outside the time window", () => {
    const rows = buildTimeline([rev(5), rev(4), rev(3, { at: T0 - 600_000 }), rev(2)], [save(4, "Kept")], 9);
    const out = collapseSmall(rows);
    expect(out.map((r) => r.revision)).toEqual([5, 4, 3, 2]);
    expect(out.find((r) => r.revision === 4)!.folded).toEqual([]);
  });
});

describe("filters and labels", () => {
  const rows = buildTimeline([rev(4, { label: "Agent: built a castle" }), rev(3, { user: "u_b" }), rev(2)], [save(2, "Named")], 4);

  it("filters named, mine and agent rows", () => {
    expect(filterTimeline(rows, "named", "u_me").map((r) => r.revision)).toEqual([2]);
    expect(filterTimeline(rows, "mine", "u_me").map((r) => r.revision)).toEqual([4, 2]);
    expect(filterTimeline(rows, "agents", "u_me").map((r) => r.revision)).toEqual([4]);
    expect(filterTimeline(rows, "all", "u_me")).toHaveLength(3);
  });

  it("names authors from the viewer's point of view", () => {
    expect(authorLine(rows[0]!, "u_me")).toBe("Your agent");
    expect(authorLine(rows[1]!, "u_me")).toBe("U_B");
    expect(authorLine(rows[2]!, "u_me")).toBe("You");
    expect(authorLine(buildTimeline([rev(2, { user: "" })], [], 2)[0]!, "u_me")).toBe("Build Party");
  });

  it("groups by day", () => {
    const now = T0;
    expect(dayLabel(now - 1000, now)).toBe("Today");
    expect(dayLabel(now - 86_400_000, now)).toBe("Yesterday");
    const g = groupByDay(buildTimeline([rev(3), rev(2, { at: T0 - 3 * 86_400_000 })], [], 3), now);
    expect(g.map((x) => x.rows.length)).toEqual([1, 1]);
  });

  it("suggests a save name from recent activity", () => {
    expect(suggestSaveName(buildTimeline([rev(3, { label: "Added the drawbridge" })], [], 3))).toBe("After the drawbridge");
    expect(suggestSaveName([])).toBe("First version");
  });
});

describe("player-facing labels", () => {
  it("says version, not revision, and drops the generated note", () => {
    expect(playerLabel('Forked from "Empty island" at revision 5')).toBe('Forked from "Empty island" at version 5');
    expect(playerLabel("Restored revision 3")).toBe("Restored version 3");
    expect(playerLabel("Starter island (generated)")).toBe("Starter island");
    expect(playerLabel("Build a castle")).toBe("Build a castle");
  });
});

describe("revision via", () => {
  it("uses the server's via, falling back to the label on older servers", () => {
    expect(viaAgentOf({ via: "agent", author: null, label: "Built a tower" })).toBe(true);
    expect(viaAgentOf({ via: "human", author: null, label: "Agent: built a tower" })).toBe(false);
    expect(viaAgentOf({ author: { userId: "u", displayName: "M", colour: "#FFFFFF", via: "agent" }, label: "x" })).toBe(true);
    expect(viaAgentOf({ author: null, label: "Agent: built a tower" })).toBe(true);
    expect(viaAgentOf({ author: null, label: "Moved a tree" })).toBe(false);
  });
});
