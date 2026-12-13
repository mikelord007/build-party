import type { AttributedProposal, Change, Proposal } from "../change.js";
import type { AppliedOperation, ChangeRecord } from "../operation.js";
import { type ApplyResult, type EngineOptions, applyProposal, entityContentOf } from "./engine.js";
import type { WorldState } from "./state.js";

// ---------------------------------------------------------------------------------------------
// Operation log (idempotency by operationId)
// ---------------------------------------------------------------------------------------------

/** Immutable, bounded log of applied operations keyed by operationId. */
export interface OperationLog {
  readonly byId: Readonly<Record<string, AppliedOperation>>;
  /** Operation ids, oldest first. */
  readonly order: readonly string[];
  readonly maxEntries: number;
}

export function createOperationLog(maxEntries = 10_000): OperationLog {
  return { byId: {}, order: [], maxEntries };
}

export function getLoggedOperation(log: OperationLog, operationId: string): AppliedOperation | undefined {
  return Object.prototype.hasOwnProperty.call(log.byId, operationId) ? log.byId[operationId] : undefined;
}

/** Append (dropping the oldest entries beyond `maxEntries`). Appending a known id is a no-op. */
export function appendOperation(log: OperationLog, applied: AppliedOperation): OperationLog {
  if (getLoggedOperation(log, applied.operationId)) return log;
  const byId: Record<string, AppliedOperation> = { ...log.byId, [applied.operationId]: applied };
  const order = [...log.order, applied.operationId];
  while (order.length > log.maxEntries) {
    const old = order.shift() as string;
    delete byId[old];
  }
  return { byId, order, maxEntries: log.maxEntries };
}

export type LoggedApplyResult =
  | { ok: true; duplicate: boolean; state: WorldState; log: OperationLog; applied: AppliedOperation }
  | Exclude<ApplyResult, { ok: true }>;

/**
 * Idempotent apply: a proposal whose operationId is already in the log returns the original
 * {@link AppliedOperation} with the state unchanged (`duplicate: true`).
 */
export function applyProposalLogged(
  state: WorldState,
  log: OperationLog,
  proposal: AttributedProposal,
  options: EngineOptions = {},
): LoggedApplyResult {
  const existing = getLoggedOperation(log, proposal.operationId);
  if (existing) return { ok: true, duplicate: true, state, log, applied: existing };
  const r = applyProposal(state, proposal, options);
  if (!r.ok) return r;
  return { ok: true, duplicate: false, state: r.state, log: appendOperation(log, r.applied), applied: r.applied };
}

// ---------------------------------------------------------------------------------------------
// Inversion (compensating proposals)
// ---------------------------------------------------------------------------------------------

function invertRecord(r: ChangeRecord): Change[] {
  switch (r.op) {
    case "add":
      return [{ op: "delete", id: r.entity.id, cascade: false }];
    case "set":
      return [{ op: "set", id: r.id, field: r.field, before: r.after, value: r.before }];
    case "delete":
      return r.entities.map((e) => ({
        op: "add" as const,
        entity: entityContentOf(e),
        restore: { author: e.author, createdAt: e.createdAt, version: e.version },
      }));
    case "move":
      return [{ op: "move", id: r.id, parent: r.before.parent, transform: r.before.transform, before: r.after }];
    case "env.set":
      return [{ op: "env.set", field: r.field, before: r.after, value: r.before }];
    case "rules.set":
      return [{ op: "rules.set", field: r.field, before: r.after, value: r.before }];
    case "terrain.edit":
      return [{ op: "terrain.revert", editId: r.record.editId }];
    case "terrain.revert":
      return [{ op: "terrain.edit", edit: r.record.edit, restore: { editId: r.record.editId, seq: r.record.seq } }];
    case "behaviour.attach":
      return [{ op: "behaviour.detach", id: r.id, key: r.behaviour.key, before: r.behaviour }];
    case "behaviour.detach":
      return [{ op: "behaviour.attach", id: r.id, behaviour: r.behaviour, index: r.index }];
  }
}

export interface InvertOptions {
  /** Fresh operation id for the compensating proposal. */
  operationId: string;
  /** `undo` (default) or `redo` (re-applying by inverting an undo). */
  kind?: "undo" | "redo";
  label?: string;
}

/**
 * Build the compensating proposal for one or more applied operations (inverted in reverse order).
 * It writes only the fields those operations wrote and carries the written values as `before`. It is
 * based on the revision *before the earliest* of them; the stamps the operations themselves wrote are
 * excluded from conflict detection (via `compensates`), so any other user's edit made at or after the
 * first operation — including one made between two operations of an undo group (e.g. recolouring an
 * entity the group added) — surfaces as `conflict:value` instead of being clobbered, while later
 * edits to other fields are preserved (rebasable).
 */
export function invertOperations(state: WorldState, applied: readonly AppliedOperation[], opts: InvertOptions): Proposal {
  if (applied.length === 0) throw new Error("nothing to invert");
  const kind = opts.kind ?? "undo";
  const changes: Change[] = [];
  for (const op of [...applied].reverse()) {
    for (const r of [...op.records].reverse()) changes.push(...invertRecord(r));
  }
  const last = applied[applied.length - 1] as AppliedOperation;
  const baseLabel = last.label.replace(/^(Undo|Redo): /, "");
  const label = opts.label ?? `${kind === "undo" ? "Undo" : "Redo"}: ${baseLabel}`;
  return {
    schemaVersion: 1,
    operationId: opts.operationId,
    worldId: state.worldId,
    branchId: state.branchId,
    baseRevision: Math.max(0, Math.min(state.revision, Math.min(...applied.map((a) => a.revision)) - 1)),
    label: label.length > 140 ? `${label.slice(0, 139)}…` : label,
    reads: [],
    changes,
    compensates: { kind, operationIds: applied.map((a) => a.operationId) },
  };
}

/** Compensating proposal for a single applied operation (see {@link invertOperations}). */
export function invertOperation(state: WorldState, applied: AppliedOperation, opts: InvertOptions): Proposal {
  return invertOperations(state, [applied], opts);
}

// ---------------------------------------------------------------------------------------------
// Per-user undo / redo stacks
// ---------------------------------------------------------------------------------------------

export interface UndoEntry {
  readonly label: string;
  readonly groupId?: string;
  /** Operations (apply order) this entry undoes / redoes. */
  readonly operationIds: readonly string[];
}

export interface UserUndoStack {
  readonly undo: readonly UndoEntry[];
  readonly redo: readonly UndoEntry[];
}

export interface UndoStacks {
  readonly users: Readonly<Record<string, UserUndoStack>>;
  readonly maxDepth: number;
}

const EMPTY_STACK: UserUndoStack = { undo: [], redo: [] };

export function createUndoStacks(maxDepth = 100): UndoStacks {
  return { users: {}, maxDepth };
}

export function userStack(stacks: UndoStacks, userId: string): UserUndoStack {
  return Object.prototype.hasOwnProperty.call(stacks.users, userId) ? (stacks.users[userId] as UserUndoStack) : EMPTY_STACK;
}

function withUser(stacks: UndoStacks, userId: string, s: UserUndoStack): UndoStacks {
  return { ...stacks, users: { ...stacks.users, [userId]: { undo: s.undo.slice(-stacks.maxDepth), redo: s.redo.slice(-stacks.maxDepth) } } };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Record an applied operation on its actor's stacks:
 * - normal operation: push onto undo (merging into the top entry when it shares `groupId`), clear redo;
 * - `compensates.kind === "undo"`: move the matching top undo entry to redo (now pointing at the undo op);
 * - `compensates.kind === "redo"`: move the matching top redo entry back to undo.
 */
export function recordOperation(stacks: UndoStacks, applied: AppliedOperation): UndoStacks {
  const userId = applied.actor.userId;
  const s = userStack(stacks, userId);
  const comp = applied.compensates;
  if (comp) {
    const from = comp.kind === "undo" ? s.undo : s.redo;
    const top = from[from.length - 1];
    if (!top || !sameIds(top.operationIds, comp.operationIds)) return stacks;
    const moved: UndoEntry = { label: top.label, operationIds: [applied.operationId], ...(top.groupId !== undefined ? { groupId: top.groupId } : {}) };
    return comp.kind === "undo"
      ? withUser(stacks, userId, { undo: s.undo.slice(0, -1), redo: [...s.redo, moved] })
      : withUser(stacks, userId, { undo: [...s.undo, moved], redo: s.redo.slice(0, -1) });
  }
  const top = s.undo[s.undo.length - 1];
  if (top && applied.groupId !== undefined && top.groupId === applied.groupId) {
    const merged: UndoEntry = { ...top, operationIds: [...top.operationIds, applied.operationId] };
    return withUser(stacks, userId, { undo: [...s.undo.slice(0, -1), merged], redo: [] });
  }
  const entry: UndoEntry = { label: applied.label, operationIds: [applied.operationId], ...(applied.groupId !== undefined ? { groupId: applied.groupId } : {}) };
  return withUser(stacks, userId, { undo: [...s.undo, entry], redo: [] });
}

export type UndoPlan =
  | { ok: true; proposal: Proposal; entry: UndoEntry }
  | { ok: false; reason: "nothingToUndo" | "nothingToRedo" | "operationMissing"; missing?: string[] };

function plan(stacks: UndoStacks, userId: string, kind: "undo" | "redo", state: WorldState, log: OperationLog, operationId: string): UndoPlan {
  const s = userStack(stacks, userId);
  const list = kind === "undo" ? s.undo : s.redo;
  const entry = list[list.length - 1];
  if (!entry) return { ok: false, reason: kind === "undo" ? "nothingToUndo" : "nothingToRedo" };
  const ops = entry.operationIds.map((id) => getLoggedOperation(log, id));
  const missing = entry.operationIds.filter((_, i) => !ops[i]);
  if (missing.length > 0) return { ok: false, reason: "operationMissing", missing };
  const proposal = invertOperations(state, ops as AppliedOperation[], {
    operationId,
    kind,
    label: `${kind === "undo" ? "Undo" : "Redo"}: ${entry.label}`.slice(0, 140),
  });
  return { ok: true, proposal, entry };
}

/**
 * Build the compensating proposal for the user's most recent undoable entry. Attribute it to the same
 * user and apply it through the normal pipeline; on success call {@link recordOperation}.
 */
export function planUndo(stacks: UndoStacks, userId: string, state: WorldState, log: OperationLog, operationId: string): UndoPlan {
  return plan(stacks, userId, "undo", state, log, operationId);
}

/** Redo counterpart of {@link planUndo}. */
export function planRedo(stacks: UndoStacks, userId: string, state: WorldState, log: OperationLog, operationId: string): UndoPlan {
  return plan(stacks, userId, "redo", state, log, operationId);
}
