import type { AppliedOperation } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { emptyUndoDepth, recordUndoDepth, undoDepthFromServer, undoStateOf } from "./undoDepth";

const ME = "usr_me";
function op(id: string, label: string, extra: Partial<AppliedOperation> = {}, userId = ME): AppliedOperation {
  return { operationId: id, label, actor: { userId }, revision: 1, records: [], ...extra } as unknown as AppliedOperation;
}

describe("undo depth", () => {
  it("starts from the server's depth after a refresh", () => {
    const d = undoDepthFromServer({ undo: 2, redo: 0, undoLabel: "Move tower", redoLabel: null });
    expect(undoStateOf(d)).toEqual({ canUndo: true, canRedo: false, undoLabel: "Move tower", redoLabel: null });
    expect(undoStateOf(emptyUndoDepth()).canUndo).toBe(false);
  });

  it("undoing a pre-refresh entry moves it to redo and keeps its label", () => {
    let d = undoDepthFromServer({ undo: 2, redo: 0, undoLabel: "Move tower", redoLabel: null });
    d = recordUndoDepth(d, op("op_u1", "Undo: Move tower", { compensates: { kind: "undo", operationIds: ["op_old"] } } as never), ME);
    expect(undoStateOf(d)).toEqual({ canUndo: true, canRedo: true, undoLabel: null, redoLabel: "Move tower" });
    d = recordUndoDepth(d, op("op_u2", "Undo: Paint wall", { compensates: { kind: "undo", operationIds: ["op_older"] } } as never), ME);
    expect(undoStateOf(d)).toEqual({ canUndo: false, canRedo: true, undoLabel: null, redoLabel: "Paint wall" });
    // Redo of an entry recorded since the snapshot must match its ids.
    d = recordUndoDepth(d, op("op_r1", "Redo: Paint wall", { compensates: { kind: "redo", operationIds: ["op_u2"] } } as never), ME);
    expect(undoStateOf(d)).toEqual({ canUndo: true, canRedo: true, undoLabel: "Paint wall", redoLabel: "Move tower" });
  });

  it("new edits push and clear redo; others' edits are ignored; groups merge", () => {
    let d = undoDepthFromServer({ undo: 0, redo: 1, undoLabel: null, redoLabel: "Recolour" });
    d = recordUndoDepth(d, op("op_other", "Theirs", {}, "usr_other"), ME);
    expect(undoStateOf(d).canRedo).toBe(true);
    d = recordUndoDepth(d, op("op_1", "Build castle", { groupId: "grp_1" } as never), ME);
    d = recordUndoDepth(d, op("op_2", "Build castle (towers)", { groupId: "grp_1" } as never), ME);
    expect(d.undo).toHaveLength(1);
    expect(d.undo[0]!.operationIds).toEqual(["op_1", "op_2"]);
    expect(undoStateOf(d)).toEqual({ canUndo: true, canRedo: false, undoLabel: "Build castle", redoLabel: null });
  });

  it("ignores a compensation that doesn't match a known top entry", () => {
    let d = recordUndoDepth(emptyUndoDepth(), op("op_1", "Move"), ME);
    d = recordUndoDepth(d, op("op_u", "Undo: x", { compensates: { kind: "undo", operationIds: ["op_zzz"] } } as never), ME);
    expect(undoStateOf(d).canUndo).toBe(true);
    expect(undoStateOf(d).canRedo).toBe(false);
  });
});
