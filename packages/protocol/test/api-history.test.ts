import { describe, expect, it } from "vitest";
import { API_ERROR_CODES, EntityImportAttribution, ReleaseStateResponse, RevisionAuthor, WorldImportsResponse } from "../src/index.js";

describe("history / publish UI API additions", () => {
  it("restoreOwnerOnly is a known error code", () => {
    expect(API_ERROR_CODES).toContain("restoreOwnerOnly");
  });

  it("revision author carries via: agent | human", () => {
    expect(RevisionAuthor.parse({ userId: "usr_a", displayName: "Ana", colour: "#F04C12", via: "agent" }).via).toBe("agent");
    expect(RevisionAuthor.safeParse({ userId: "usr_a", displayName: "Ana", colour: null, via: "manual" }).success).toBe(false);
  });

  it("per-entity import attribution", () => {
    const row = {
      entityId: "im0123456789abcdef0123",
      importId: "imp-0123456789abcdef0123",
      sourceWorldId: null,
      sourceReleaseId: "rel_abc",
      sourceTitle: "Castle Island",
      sourceRevision: 4,
      importedBy: { userId: "usr_b", displayName: "Ben" },
      at: "2026-12-14T10:00:00.000Z",
    };
    expect(EntityImportAttribution.parse(row)).toEqual(row);
    expect(WorldImportsResponse.parse({ worldId: "wld_a", branchId: "main", imports: [row] }).imports).toHaveLength(1);
    expect(EntityImportAttribution.safeParse({ ...row, extra: 1 }).success).toBe(false);
    expect(EntityImportAttribution.safeParse({ ...row, sourceTitle: null }).success).toBe(true);
  });

  it("release state response", () => {
    const ok = ReleaseStateResponse.safeParse({
      releaseId: "rel_a",
      worldId: "wld_a",
      revision: 3,
      title: "Castle",
      readOnly: true,
      remixAllowed: false,
      canImport: false,
      scrubbed: true,
      state: { entities: {} },
      terrainHeights: null,
      assets: [{ hash: "sha256:" + "0".repeat(64), kind: "model", bytes: 10 }],
    });
    expect(ok.success).toBe(true);
  });
});
