import { describe, expect, it } from "vitest";
import type { LineageNodeDto } from "@buildparty/protocol";
import { countNodes, originLine, originOf } from "./lineage";

const node = (p: Partial<LineageNodeDto>): LineageNodeDto => ({ worldId: "w", title: "T", redacted: false, kind: "origin", from: null, releases: [], creatorName: null, current: false, children: [], ...p });

describe("lineage", () => {
  it("finds the parent of the current world", () => {
    const root = node({ worldId: "a", title: "Castle", children: [node({ worldId: "b", kind: "fork", current: true, from: { revision: 7, revisionId: null, releaseId: null, checkpointId: null } })] });
    const o = originOf(root)!;
    expect(o).toMatchObject({ kind: "fork", title: "Castle", worldId: "a", revision: 7 });
    expect(originLine(o)).toBe("Forked from “Castle” at version 7");
    expect(countNodes(root)).toBe(2);
  });

  it("keeps private parents redacted", () => {
    const root = node({ worldId: null, title: "Private world", redacted: true, children: [node({ kind: "remix", current: true })] });
    const o = originOf(root)!;
    expect(o.title).toBeNull();
    expect(originLine(o)).toBe("Remixed from a private world");
  });

  it("is null for an origin world", () => {
    expect(originOf(node({ current: true }))).toBeNull();
  });
});
