/**
 * The receiving user's undo / redo depth on a networked branch.
 *
 * The server persists each user's undo stacks and reports their depth and top labels in
 * `world.snapshot.undo` (so a refresh keeps them). After the snapshot, the client follows the same
 * rules as the server's `recordOperation` for its own committed operations. Entries that existed
 * before the snapshot are opaque placeholders (we only know the top label), so a compensating
 * operation pops them without matching operation ids: the server already checked the match.
 */
import type { AppliedOperation } from "@buildparty/protocol";
import type { UndoState } from "../engine/sources";

interface Entry {
  /** null = an entry from before the snapshot whose label the server did not report. */
  label: string | null;
  groupId?: string;
  /** Known only for entries recorded since the snapshot. */
  operationIds: string[] | null;
}

export interface UndoDepth {
  undo: Entry[];
  redo: Entry[];
}

export interface ServerUndo {
  undo: number;
  redo: number;
  undoLabel: string | null;
  redoLabel: string | null;
}

/** Upper bound on placeholder entries kept per list (the server persists far fewer). */
const MAX = 200;

export function emptyUndoDepth(): UndoDepth {
  return { undo: [], redo: [] };
}

function placeholders(n: number, topLabel: string | null): Entry[] {
  const count = Math.max(0, Math.min(MAX, Math.floor(n)));
  const out: Entry[] = Array.from({ length: count }, () => ({ label: null, operationIds: null }));
  if (count > 0) out[count - 1] = { label: topLabel, operationIds: null };
  return out;
}

/** Depth from the server's `world.snapshot.undo` (replaces whatever the client had). */
export function undoDepthFromServer(u: ServerUndo): UndoDepth {
  return { undo: placeholders(u.undo, u.undoLabel), redo: placeholders(u.redo, u.redoLabel) };
}

/** "Undo: move tower" -> "move tower" (labels of compensating operations name the entry they move). */
function stripPrefix(label: string): string {
  return label.replace(/^(Undo|Redo):\s*/i, "");
}

/** Apply one committed operation; only the receiving user's own operations change the depth. */
export function recordUndoDepth(d: UndoDepth, op: AppliedOperation, userId: string): UndoDepth {
  if (op.actor.userId !== userId) return d;
  const comp = op.compensates;
  if (comp) {
    const from = comp.kind === "undo" ? d.undo : d.redo;
    const top = from[from.length - 1];
    if (!top) return d;
    // A known entry must match (as on the server); a placeholder is trusted.
    if (top.operationIds && !(top.operationIds.length === comp.operationIds.length && top.operationIds.every((x, i) => x === comp.operationIds[i]))) return d;
    const moved: Entry = { label: top.label ?? stripPrefix(op.label), operationIds: [op.operationId], ...(top.groupId !== undefined ? { groupId: top.groupId } : {}) };
    return comp.kind === "undo"
      ? { undo: d.undo.slice(0, -1), redo: [...d.redo, moved].slice(-MAX) }
      : { undo: [...d.undo, moved].slice(-MAX), redo: d.redo.slice(0, -1) };
  }
  const top = d.undo[d.undo.length - 1];
  if (top && top.operationIds && op.groupId !== undefined && top.groupId === op.groupId) {
    return { undo: [...d.undo.slice(0, -1), { ...top, operationIds: [...top.operationIds, op.operationId] }], redo: [] };
  }
  const entry: Entry = { label: op.label, operationIds: [op.operationId], ...(op.groupId !== undefined ? { groupId: op.groupId } : {}) };
  return { undo: [...d.undo, entry].slice(-MAX), redo: [] };
}

export function undoStateOf(d: UndoDepth): UndoState {
  const u = d.undo[d.undo.length - 1];
  const r = d.redo[d.redo.length - 1];
  return { canUndo: Boolean(u), canRedo: Boolean(r), undoLabel: u?.label ?? null, redoLabel: r?.label ?? null };
}
