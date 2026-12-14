import { describe, expect, it } from "vitest";
import type { AppliedOperation } from "@buildparty/protocol";
import { behaviourInfo, entityChanges, humanise } from "./inspectorInfo";

const op = (revision: number, records: unknown[], extra: Partial<AppliedOperation> = {}) =>
  ({ operationId: `op_${revision}`, revision, label: `Change ${revision}`, actor: { userId: "usr_a", role: "owner", via: "manual" }, records, timestamp: 1000 + revision, ...extra }) as unknown as AppliedOperation;

describe("behaviourInfo", () => {
  it("names built-ins with a description and readable params", () => {
    const b = behaviourInfo({ key: "checkpoint", params: { index: 2, total: 4, lap: true, nested: { a: 1 } } as never, enabled: true });
    expect(b.name).toBe("Checkpoint");
    expect(b.description).toMatch(/race gate/i);
    expect(b.params).toEqual([
      { label: "Index", value: "2" },
      { label: "Total", value: "4" },
      { label: "Lap", value: "yes" },
    ]);
  });
  it("matches numbered instance keys and humanises unknown ones", () => {
    expect(behaviourInfo({ key: "spin-2", params: { speedDegPerSec: 45.123 }, enabled: false }).params[0]).toEqual({ label: "Speed deg per sec", value: "45.12" });
    expect(behaviourInfo({ key: "glowPulse", params: {}, enabled: true })).toMatchObject({ name: "Glow pulse", description: "A custom behaviour." });
    expect(humanise("maxSpeed")).toBe("Max speed");
  });
});

describe("entityChanges", () => {
  it("lists operations touching the entity, newest first, with undo marked", () => {
    const h = [
      op(1, [{ op: "add", entity: { id: "ent_a" } }]),
      op(2, [{ op: "set", id: "ent_b", field: "name" }]),
      op(3, [{ op: "move", id: "ent_a" }]),
      op(4, [{ op: "set", id: "ent_a", field: "material.baseColour" }], { compensates: { kind: "undo", operationIds: ["op_3"] } } as Partial<AppliedOperation>),
      op(5, [{ op: "delete", entities: [{ id: "ent_c" }, { id: "ent_a" }] }]),
    ];
    const c = entityChanges(h, "ent_a");
    expect(c.map((x) => [x.revision, x.kind])).toEqual([
      [5, "deleted"],
      [4, "undo"],
      [3, "moved"],
      [1, "created"],
    ]);
    expect(c[0]!.at).toBe(1005);
    expect(entityChanges(h, "ent_a", 2)).toHaveLength(2);
  });
});
