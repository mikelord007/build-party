/**
 * Networked WorldSource + EditSink over the world room.
 *
 * Authority is the server: the document only changes from `world.snapshot` and `edit.committed`
 * (applied strictly in revision order; a gap sends `world.resync` and holds later operations until
 * it is filled). Proposals, undo and redo are messages; their promises settle from the room's answer
 * (`edit.committed` with the same operation id, `edit.rejected`, `edit.conflict`). Nothing is applied
 * optimistically to the document: the engine only previews drags locally until the commit arrives.
 *
 * Model GLBs and collision meshes are fetched by hash before the first snapshot is shown; entities
 * that arrive later render as honest placeholders until their bytes are in, then swap.
 */
import {
  type AppliedOperation,
  type ClientProposal,
  type EditRejectionCode,
  type Entity,
  type OperationLog,
  type WorldSnapshot as WireSnapshot,
  type WorldState,
  appendOperation,
  createId,
  createOperationLog,
  getEntityPath,
} from "@buildparty/protocol";
import type { EditResult, EditSink, InstanceBatch, UndoState, WorldEvent, WorldSnapshot, WorldSource } from "../engine/sources";
import { instanceBatchFromDoc } from "./instanceDocs";
import { createStore, type Store } from "../lib/store";
import type { AssetLoader } from "./assets";
import { ReplayError, applyCommitted, terrainDirty } from "./replay";
import { type UndoDepth, emptyUndoDepth, recordUndoDepth, undoDepthFromServer, undoStateOf } from "./undoDepth";

export interface ConflictCard {
  operationId: string;
  label: string;
  /** Field-level conflicts the person can see: who changed what to which value. */
  items: { id: string | null; name: string; field: string; mine: unknown; theirs: unknown; theirAuthor: string | null }[];
  deleted: { id: string; name: string; candidates: { id: string; name: string }[] }[];
  choices: ("keepMine" | "keepTheirs" | "retarget" | "cancel")[];
  people: Record<string, { displayName: string; colour: string }>;
}

export interface SaveState {
  /** Proposals sent and not yet answered. */
  pending: number;
  /** Last revision we know is durable (server acks are sent after the commit). */
  revision: number;
  at: number;
  /** Last edit -> ack latency in ms (own edits). */
  lastAckMs: number | null;
}

interface Pending {
  resolve: (r: EditResult) => void;
  label: string;
  sentAt: number;
  timer: ReturnType<typeof setTimeout>;
  kind: "propose" | "undo" | "redo" | "resolve";
}

export interface NetWorldDeps {
  userId: string;
  send: (type: string, payload: unknown) => boolean;
  canEdit: () => boolean;
  assets: AssetLoader;
  /** Called after assets for already-applied entities arrive (physics resync). */
  onAssetsLoaded?: () => void;
}

const REJECT_COPY: Partial<Record<EditRejectionCode, string>> = {
  forbidden: "Your role can't change this world.",
  rateLimited: "That's a lot of edits at once. Give it a second.",
  leaseLost: "This world is moving to another server. Try again in a moment.",
  unavailable: "That change couldn't be saved. Try again.",
  nothingToUndo: "Nothing to undo",
  nothingToRedo: "Nothing to redo",
  unknownOperation: "That edit is too old to undo here.",
  invalid: "That change doesn't fit this world any more.",
};

/** A procgen part entity (`assets.prefab.params.part`) somewhere under one of `roots`. */
function isPartUnder(s: WorldState, e: Entity, roots: ReadonlySet<string>): boolean {
  if (typeof (e.assets as { prefab?: { params?: { part?: unknown } } }).prefab?.params?.part !== "string") return false;
  let id = e.parent;
  for (let i = 0; id && i < 64; i++) {
    if (roots.has(id)) return true;
    id = s.entities[id]?.parent ?? null;
  }
  return false;
}

export class NetWorld implements WorldSource, EditSink {
  private state: WorldState | null = null;
  private readonly listeners = new Set<(e: WorldEvent) => void>();
  private readonly undoListeners = new Set<(s: UndoState) => void>();
  /** Own undo / redo depth: seeded from the server's `world.snapshot.undo`, then followed locally. */
  private stacks: UndoDepth = emptyUndoDepth();
  private log: OperationLog = createOperationLog(2000);
  private readonly pending = new Map<string, Pending>();
  /** Operations that arrived ahead of a gap, keyed by revision. */
  private readonly ahead = new Map<number, AppliedOperation>();
  private resyncAsked = 0;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly loading = new Set<string>();
  /** Instanced batches drawn from instance documents (entity id -> batch), and what each was built from. */
  private readonly batches = new Map<string, InstanceBatch>();
  private readonly batchSig = new Map<string, string>();
  /** Applied operations in order since join (history panel, activity feed). */
  readonly history: AppliedOperation[] = [];
  readonly conflicts: Store<ConflictCard[]> = createStore<ConflictCard[]>([]);
  readonly saved: Store<SaveState> = createStore<SaveState>({ pending: 0, revision: 0, at: Date.now(), lastAckMs: null });
  /** Remote -> local commit observations (for the perf doc): operationId -> receive time. */
  readonly commitTimes = new Map<string, number>();
  readonly counters = { snapshots: 0, committed: 0, gaps: 0, resyncs: 0, rejected: 0, conflicts: 0 };
  private readonly snapshotWaiters: (() => void)[] = [];
  manifestHash: string | null = null;

  constructor(private readonly deps: NetWorldDeps) {}

  get ready(): boolean {
    return this.state !== null;
  }

  get worldState(): WorldState {
    if (!this.state) throw new Error("world not loaded yet");
    return this.state;
  }

  /** Resolves when the first snapshot (and its assets) is in. */
  whenReady(): Promise<void> {
    return this.state ? Promise.resolve() : new Promise((r) => this.snapshotWaiters.push(r));
  }

  // --------------------------------------------------------------------------- room messages

  onMessage(type: string, payload: unknown): boolean {
    switch (type) {
      case "world.snapshot":
        this.enqueue(() => this.applySnapshot(payload as WireSnapshot));
        return true;
      case "edit.committed": {
        const m = payload as { operation: AppliedOperation; manifestHash?: string };
        this.commitTimes.set(m.operation.operationId, performance.now());
        if (this.commitTimes.size > 500) this.commitTimes.delete(this.commitTimes.keys().next().value as string);
        this.enqueue(() => this.applyOperation(m.operation, m.manifestHash ?? null));
        return true;
      }
      case "world.resync": {
        const m = payload as { mode: "operations"; operations: AppliedOperation[] } | { mode: "snapshot"; state: WorldState };
        if (m.mode === "operations") for (const op of m.operations) this.enqueue(() => this.applyOperation(op, null));
        else this.enqueue(() => this.applySnapshot({ revision: m.state.revision, revisionId: null, manifestHash: null, state: m.state, terrainHeights: null, assets: [] }));
        this.enqueue(async () => {
          this.resyncAsked = 0;
          this.drainAhead();
        });
        return true;
      }
      case "edit.rejected":
        this.onRejected(payload as { operationId: string; code?: EditRejectionCode; message?: string; reservedBy?: { userId: string } });
        return true;
      case "edit.conflict":
        this.onConflict(payload as { operationId: string; report: { changes: unknown[]; reads: unknown[] }; choices: ConflictCard["choices"]; people?: ConflictCard["people"] });
        return true;
      case "reserve.state":
        this.onReserveState(payload as { reservationId: string; status: string });
        return true;
      default:
        return false;
    }
  }

  /** Ask for everything after our revision (after a reconnect into the same seat the room does this itself). */
  requestResync(): void {
    const known = this.state?.revision ?? null;
    if (this.deps.send("world.resync", { knownRevision: known })) this.resyncAsked = Date.now();
  }

  private enqueue(fn: () => Promise<void> | void): void {
    this.queue = this.queue.then(fn).catch((err) => console.error("world update failed", err));
  }

  private async applySnapshot(s: WireSnapshot): Promise<void> {
    if (this.disposed) return;
    this.counters.snapshots++;
    this.deps.assets.branchId = s.state.branchId;
    this.deps.assets.noteAssets(s.assets);
    const entities = Object.values(s.state.entities);
    const first = this.state === null;
    if (first) {
      // First load: fetch dependencies behind the loading screen (bounded wait; placeholders after).
      await Promise.race([this.deps.assets.preload(entities), new Promise((r) => setTimeout(r, 15000))]);
    } else void this.deps.assets.preload(entities).then(() => this.afterAssets(entities.map((e) => e.id)));
    if (this.disposed) return;
    const prev = this.state;
    this.state = s.state;
    this.manifestHash = s.manifestHash;
    // Server-persisted depth (survives a refresh). A resync snapshot without it keeps ours.
    if (s.undo) {
      this.stacks = undoDepthFromServer(s.undo);
      this.emitUndo();
    }
    for (const [rev] of this.ahead) if (rev <= s.state.revision) this.ahead.delete(rev);
    if (prev) this.emitDiff(prev, s.state);
    this.markSaved(s.state.revision);
    if (first) for (const w of this.snapshotWaiters.splice(0)) w();
    this.drainAhead();
    this.syncInstances();
  }

  /**
   * Keep the instanced batches in step with the instancing entities (forests, scenery): fetch each
   * batch's instance document and prototype model, then hand InstanceView a typed batch. The batch
   * entity itself draws nothing.
   */
  private syncInstances(): void {
    if (!this.state) return;
    const live = new Set<string>();
    for (const e of Object.values(this.state.entities)) {
      const inst = e.assets.instancing;
      if (!inst?.instances || !e.assets.model || e.pending) continue;
      live.add(e.id);
      const sig = `${inst.instances}|${e.assets.model}|${e.tags.join(",")}`;
      if (this.batchSig.get(e.id) === sig) continue;
      this.batchSig.set(e.id, sig);
      void this.loadBatch(e, inst.instances, sig);
    }
    for (const id of [...this.batchSig.keys()]) {
      if (live.has(id)) continue;
      this.batchSig.delete(id);
      if (this.batches.delete(id)) this.emit({ type: "instances.remove", batchId: id });
    }
  }

  private async loadBatch(e: Entity, instances: string, sig: string): Promise<void> {
    const [doc] = await Promise.all([this.deps.assets.fetchJson(instances), this.deps.assets.preload([e])]);
    if (this.disposed || this.batchSig.get(e.id) !== sig) return;
    const batch = doc ? instanceBatchFromDoc(e, doc) : null;
    if (!batch) {
      this.batchSig.delete(e.id); // allow a retry on the next change
      return;
    }
    this.batches.set(e.id, batch);
    this.emit({ type: "instances.set", batch });
  }

  private emitDiff(prev: WorldState, next: WorldState): void {
    for (const [id, e] of Object.entries(prev.entities)) if (!next.entities[id]) this.emit({ type: "entity.remove", id, previous: e });
    for (const [id, e] of Object.entries(next.entities)) {
      const before = prev.entities[id];
      if (!before) this.emit({ type: "entity.add", entity: e });
      else if (before.version !== e.version || JSON.stringify(before) !== JSON.stringify(e)) this.emit({ type: "entity.update", entity: e, previous: before });
    }
    if (JSON.stringify(prev.environment) !== JSON.stringify(next.environment)) this.emit({ type: "environment", environment: next.environment });
    if (JSON.stringify(prev.terrain) !== JSON.stringify(next.terrain)) this.emit({ type: "terrain", edits: next.terrain.edits, dirty: null });
    this.emit({ type: "revision", revision: next.revision });
  }

  private async applyOperation(op: AppliedOperation, manifestHash: string | null): Promise<void> {
    if (this.disposed || !this.state) {
      if (this.state === null) this.ahead.set(op.revision, op);
      return;
    }
    const cur = this.state.revision;
    if (op.revision <= cur) {
      // Already applied (duplicate delivery, or resync overlap): still settle our own promise.
      this.settle(op);
      return;
    }
    if (op.revision > cur + 1) {
      this.ahead.set(op.revision, op);
      this.counters.gaps++;
      if (!this.resyncAsked || Date.now() - this.resyncAsked > 3000) {
        this.counters.resyncs++;
        this.requestResync();
      }
      return;
    }
    let next: WorldState;
    try {
      next = applyCommitted(this.state, op);
    } catch (err) {
      if (err instanceof ReplayError) {
        console.warn("replay failed, asking for a snapshot", err.message);
        if (this.deps.send("world.resync", { knownRevision: null })) this.resyncAsked = Date.now();
        return;
      }
      throw err;
    }
    const prev = this.state;
    this.state = next;
    if (manifestHash) this.manifestHash = manifestHash;
    this.stacks = recordUndoDepth(this.stacks, op, this.deps.userId);
    this.log = appendOperation(this.log, op);
    this.history.push(op);
    if (this.history.length > 500) this.history.splice(0, this.history.length - 500);
    this.counters.committed++;
    // Dependencies of new / changed entities (a re-theme swaps `assets.model` in place).
    const changed = op.records.flatMap((r) => (r.op === "add" ? [r.entity] : r.op === "set" && r.field.startsWith("assets") ? [next.entities[r.id]].filter(Boolean) as Entity[] : []));
    // Link part-tree GLBs before the renderer sees the parts (no placeholder flash).
    this.deps.assets.link(changed);
    this.emitRecords(prev, op);
    this.syncInstances();
    this.emit({ type: "revision", revision: next.revision });
    this.markSaved(next.revision);
    this.settle(op);
    this.emitUndo();
    // A prefab root's model changed: its parts draw nodes of that GLB, so they reload with it.
    const roots = new Set(changed.filter((e) => op.records.some((r) => r.op === "set" && r.id === e.id && r.field.startsWith("assets"))).map((e) => e.id));
    const parts = roots.size ? Object.values(next.entities).filter((e) => !changed.includes(e) && isPartUnder(next, e, roots)) : [];
    const touched = [...changed, ...parts];
    if (parts.length && this.deps.assets.ready(touched)) for (const e of parts) this.emit({ type: "entity.update", entity: e, previous: e });
    if (touched.length && !this.deps.assets.ready(touched)) {
      for (const e of touched) this.loading.add(e.id);
      void this.deps.assets.preload(touched).then(() => this.afterAssets(touched.map((e) => e.id)));
    }
  }

  private afterAssets(ids: string[]): void {
    if (this.disposed || !this.state) return;
    for (const id of ids) {
      const e = this.state.entities[id];
      if (e && this.loading.delete(id)) this.emit({ type: "entity.update", entity: e, previous: e });
    }
    this.deps.onAssetsLoaded?.();
  }

  /** Entity ids still waiting for their model / collision bytes. */
  get loadingIds(): ReadonlySet<string> {
    return this.loading;
  }

  private drainAhead(): void {
    if (!this.state) return;
    for (;;) {
      const next = this.ahead.get(this.state.revision + 1);
      if (!next) break;
      this.ahead.delete(next.revision);
      void this.applyOperation(next, null);
    }
    for (const [rev] of this.ahead) if (rev <= this.state.revision) this.ahead.delete(rev);
  }

  private emitRecords(prev: WorldState, op: AppliedOperation): void {
    const s = this.state!;
    let env = false;
    let terrain = false;
    const updated = new Set<string>();
    for (const r of op.records) {
      switch (r.op) {
        case "add": {
          const e = s.entities[r.entity.id];
          if (e) this.emit({ type: "entity.add", entity: e });
          break;
        }
        case "set":
        case "move":
        case "behaviour.attach":
        case "behaviour.detach":
          updated.add(r.id);
          break;
        case "delete":
          for (const e of r.entities) if (prev.entities[e.id]) this.emit({ type: "entity.remove", id: e.id, previous: e });
          break;
        case "env.set":
          env = true;
          break;
        case "terrain.edit":
        case "terrain.revert":
          terrain = true;
          break;
        default:
          break;
      }
    }
    for (const id of updated) {
      const e = s.entities[id];
      const before = prev.entities[id];
      if (e && before) this.emit({ type: "entity.update", entity: e, previous: before });
    }
    if (env) this.emit({ type: "environment", environment: s.environment });
    if (terrain) this.emit({ type: "terrain", edits: s.terrain.edits, dirty: terrainDirty(op) });
  }

  private markSaved(revision: number): void {
    this.saved.set((v) => ({ ...v, revision, at: Date.now() }));
  }

  // --------------------------------------------------------------------------- settle

  private settle(op: AppliedOperation): void {
    // Runs right after our own operation applied: queued edits of the same entities rebase onto it.
    this.releaseInflight(op.operationId, true);
    const p = this.pending.get(op.operationId);
    if (!p) return;
    this.pending.delete(op.operationId);
    clearTimeout(p.timer);
    const ms = performance.now() - p.sentAt;
    this.saved.set((v) => ({ ...v, pending: this.pending.size, lastAckMs: Math.round(ms) }));
    p.resolve({ ok: true, revision: op.revision, operationId: op.operationId, label: op.label });
  }

  private fail(operationId: string, r: Extract<EditResult, { ok: false }>): void {
    this.releaseInflight(operationId, false);
    const p = this.pending.get(operationId);
    if (!p) return;
    this.pending.delete(operationId);
    clearTimeout(p.timer);
    this.saved.set((v) => ({ ...v, pending: this.pending.size }));
    p.resolve(r);
  }

  private onRejected(m: { operationId: string; code?: EditRejectionCode; message?: string }): void {
    this.counters.rejected++;
    const code = m.code ?? "invalid";
    const kind = code === "nothingToUndo" || code === "nothingToRedo" ? "nothing" : code === "invalid" ? "invalid" : "unavailable";
    this.fail(m.operationId, { ok: false, kind, message: code === "reserved" || code === "invalid" ? (m.message ?? REJECT_COPY[code] ?? "That change wasn't applied.") : (REJECT_COPY[code] ?? m.message ?? "That change wasn't applied."), detail: { code } });
  }

  private onConflict(m: { operationId: string; report: { changes: unknown[]; reads: unknown[] }; choices: ConflictCard["choices"]; people?: ConflictCard["people"] }): void {
    this.counters.conflicts++;
    const label = this.pending.get(m.operationId)?.label ?? "Your change";
    const s = this.state;
    const name = (id: string | null | undefined) => (id && s?.entities[id]?.name) || "something";
    const items: ConflictCard["items"] = [];
    const deleted: ConflictCard["deleted"] = [];
    for (const a of [...m.report.changes, ...m.report.reads] as Record<string, unknown>[]) {
      if (a["class"] === "conflict:value") {
        const author = a["currentAuthor"] as { userId: string } | null;
        items.push({ id: (a["id"] as string) ?? null, name: name(a["id"] as string), field: String(a["field"]), mine: a["proposed"], theirs: a["current"], theirAuthor: author?.userId ?? null });
      } else if (a["class"] === "conflict:deleted") {
        deleted.push({ id: String(a["id"]), name: String(a["id"]), candidates: ((a["retargetCandidates"] as string[]) ?? []).map((id) => ({ id, name: name(id) })) });
      }
    }
    this.conflicts.set((list) => [...list.filter((c) => c.operationId !== m.operationId), { operationId: m.operationId, label, items, deleted, choices: m.choices, people: m.people ?? {} }]);
    const first = items.find((x) => x.theirAuthor)?.theirAuthor ?? null;
    const who = !first ? "Someone" : first === this.deps.userId ? "You (in another tab)" : (m.people?.[first]?.displayName ?? "Someone");
    this.fail(m.operationId, { ok: false, kind: "conflict", message: `${who} changed this first. Choose which version to keep.`, detail: { operationId: m.operationId } });
  }

  /** Answer a conflict card. keepMine / retarget re-submit under a fresh operation id. */
  resolveConflict(operationId: string, choice: ConflictCard["choices"][number], retargetId?: string): Promise<EditResult> {
    const card = this.conflicts.get().find((c) => c.operationId === operationId);
    this.conflicts.set((list) => list.filter((c) => c.operationId !== operationId));
    const newOperationId = createId("operation");
    const msg = { operationId, choice, ...(retargetId ? { retargetId } : {}), ...(choice === "keepMine" || choice === "retarget" ? { newOperationId } : {}) };
    if (!this.deps.send("edit.resolve", msg)) return Promise.resolve({ ok: false, kind: "unavailable", message: "You're offline. Try again when you're back." });
    if (choice === "keepTheirs" || choice === "cancel") return Promise.resolve({ ok: false, kind: "nothing", message: choice === "keepTheirs" ? "Kept their version." : "Cancelled." });
    return this.track(newOperationId, card?.label ?? "Resolve", "resolve");
  }

  private track(operationId: string, label: string, kind: Pending["kind"]): Promise<EditResult> {
    return new Promise<EditResult>((resolve) => {
      const timer = setTimeout(() => this.fail(operationId, { ok: false, kind: "unavailable", message: "The server didn't answer. Your change may not have been saved." }), 15000);
      this.pending.set(operationId, { resolve, label, sentAt: performance.now(), timer, kind });
      this.saved.set((v) => ({ ...v, pending: this.pending.size }));
    });
  }

  // --------------------------------------------------------------------------- WorldSource

  snapshot(): WorldSnapshot {
    const s = this.worldState;
    return { worldId: s.worldId, branchId: s.branchId, revision: s.revision, terrain: { descriptor: s.terrain.descriptor, edits: s.terrain.edits }, environment: s.environment, entities: Object.values(s.entities), instanceBatches: [...this.batches.values()] };
  }

  subscribe(listener: (event: WorldEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: WorldEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  // --------------------------------------------------------------------------- EditSink

  context(): { worldId: string; branchId: string; baseRevision: number; userId: string } {
    const s = this.worldState;
    return { worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, userId: this.deps.userId };
  }

  canEdit(): boolean {
    return this.deps.canEdit();
  }

  private drag: { reservationId: string; timer: ReturnType<typeof setInterval> } | null = null;
  /** Reservation answers seen (diagnostics / tests). */
  readonly reservations = { granted: 0, denied: 0, renewed: 0, released: 0 };

  /** Soft-lock what we're dragging so a collaborator's edit to it waits (renewed while held). */
  beginDrag(ids: readonly string[]): void {
    this.endDrag();
    if (!ids.length || !this.deps.canEdit()) return;
    const reservationId = createId("operation").replace(/^op_/, "res_");
    if (!this.deps.send("reserve.acquire", { reservationId, purpose: "drag", target: { kind: "entities", ids: ids.slice(0, 64) }, ttlMs: 4000 })) return;
    const timer = setInterval(() => this.deps.send("reserve.renew", { reservationId, ttlMs: 4000 }), 2500);
    this.drag = { reservationId, timer };
  }

  endDrag(): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    clearInterval(d.timer);
    this.deps.send("reserve.release", { reservationId: d.reservationId });
  }

  onReserveState(m: { reservationId: string; status: string }): void {
    if (m.status === "granted") this.reservations.granted++;
    else if (m.status === "denied") this.reservations.denied++;
    else if (m.status === "renewed") this.reservations.renewed++;
    else if (m.status === "released") this.reservations.released++;
  }

  // --------------------------------------------------------------------------- per-entity edit queue
  //
  // A person must never conflict with themselves. Proposals carry `before` values read from the
  // committed document; a second move of the same object sent before the first one's commit came back
  // would carry the PRE-first value and the engine would report the person's own edit as a conflict.
  // So while a proposal for an entity is in flight, later proposals touching it wait here; superseded
  // waiting moves of the same object coalesce (latest wins, all promises settle with its result); and
  // when the in-flight one commits, the waiting one's `before` values are re-read from the document
  // as it is right after that commit (a failure leaves them unchanged, so real conflicts still show).

  /** Entity id -> operation id of our in-flight proposal touching it. */
  private readonly inflight = new Map<string, string>();
  private readonly waiting: { proposal: ClientProposal; ids: string[]; resolvers: ((r: EditResult) => void)[] }[] = [];

  private static touched(proposal: ClientProposal): string[] {
    const ids = new Set<string>();
    for (const c of proposal.changes as readonly { op: string; id?: unknown }[]) if (c.op !== "add" && typeof c.id === "string") ids.add(c.id);
    return [...ids];
  }

  /** Single-entity moves / sets of the same fields: the later one fully replaces the earlier. */
  private static coalescable(a: ClientProposal, b: ClientProposal): boolean {
    const key = (p: ClientProposal) => (p.changes as readonly { op: string; id?: string; field?: string }[]).map((c) => (c.op === "move" ? `move:${c.id}` : c.op === "set" ? `set:${c.id}:${c.field}` : null));
    const ka = key(a);
    const kb = key(b);
    return ka.length > 0 && !ka.includes(null) && ka.length === kb.length && ka.every((k, i) => k === kb[i]);
  }

  /** Re-read `before` for the entities our just-committed operation wrote (others keep theirs). */
  private rebase(proposal: ClientProposal, ids: ReadonlySet<string>): ClientProposal {
    const s = this.state;
    if (!s) return proposal;
    const changes = (proposal.changes as readonly Record<string, unknown>[]).map((c) => {
      if (!("before" in c) || typeof c["id"] !== "string" || !ids.has(c["id"] as string)) return c;
      const e = s.entities[c["id"] as string];
      if (!e) return c;
      if (c["op"] === "move") return { ...c, before: { parent: e.parent, transform: e.transform } };
      if (c["op"] === "set" && typeof c["field"] === "string") return { ...c, before: (getEntityPath(e, c["field"] as string) ?? null) as never };
      return c;
    });
    return { ...proposal, changes, baseRevision: Math.max(proposal.baseRevision, s.revision) } as ClientProposal;
  }

  private releaseInflight(operationId: string, committed: boolean): void {
    const released = new Set<string>();
    for (const [id, op] of this.inflight) if (op === operationId) {
      this.inflight.delete(id);
      released.add(id);
    }
    if (!released.size) return;
    for (let i = 0; i < this.waiting.length; ) {
      const w = this.waiting[i]!;
      if (w.ids.some((id) => this.inflight.has(id))) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      const proposal = committed ? this.rebase(w.proposal, released) : w.proposal;
      void this.sendNow(proposal, w.ids).then((r) => {
        for (const res of w.resolvers) res(r);
      });
    }
  }

  private sendNow(proposal: ClientProposal, ids: string[]): Promise<EditResult> {
    for (const id of ids) this.inflight.set(id, proposal.operationId);
    const p = this.track(proposal.operationId, proposal.label ?? "Change", "propose");
    if (!this.deps.send("edit.propose", proposal)) this.fail(proposal.operationId, { ok: false, kind: "unavailable", message: "You're offline. That change wasn't saved." });
    return p;
  }

  /** Proposals waiting for an earlier edit of the same object (tests / diagnostics). */
  get queuedEdits(): number {
    return this.waiting.length;
  }

  propose(proposal: ClientProposal): Promise<EditResult> {
    if (!this.deps.canEdit()) return Promise.resolve({ ok: false, kind: "invalid", message: "Your role can't change this world." });
    const ids = NetWorld.touched(proposal);
    if (!ids.some((id) => this.inflight.has(id))) return this.sendNow(proposal, ids);
    return new Promise<EditResult>((resolve) => {
      const last = this.waiting[this.waiting.length - 1];
      if (last && NetWorld.coalescable(last.proposal, proposal)) {
        // A newer move of the same object replaces the waiting one (one commit; both callers settle).
        last.proposal = proposal;
        last.resolvers.push(resolve);
        return;
      }
      this.waiting.push({ proposal, ids, resolvers: [resolve] });
      this.saved.set((v) => ({ ...v, pending: this.pending.size + this.waiting.length }));
    });
  }

  private undoRedo(kind: "undo" | "redo"): Promise<EditResult> {
    if (!this.deps.canEdit()) return Promise.resolve({ ok: false, kind: "nothing", message: "Your role can't change this world." });
    const operationId = createId("operation");
    const st = this.undoState();
    const p = this.track(operationId, (kind === "undo" ? st.undoLabel : st.redoLabel) ?? kind, kind);
    if (!this.deps.send(kind === "undo" ? "edit.undo" : "edit.redo", { operationId })) this.fail(operationId, { ok: false, kind: "unavailable", message: "You're offline. Try again when you're back." });
    return p;
  }

  undo(): Promise<EditResult> {
    return this.undoRedo("undo");
  }

  redo(): Promise<EditResult> {
    return this.undoRedo("redo");
  }

  undoState(): UndoState {
    return undoStateOf(this.stacks);
  }

  private emitUndo(): void {
    const us = this.undoState();
    for (const l of [...this.undoListeners]) l(us);
  }

  subscribeUndo(listener: (state: UndoState) => void): () => void {
    this.undoListeners.add(listener);
    return () => this.undoListeners.delete(listener);
  }

  /** Environment edits through the normal undoable path (env.set with before). */
  setEnvironment(field: string, value: unknown, label: string): Promise<EditResult> {
    const s = this.worldState;
    const before = field.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), s.environment);
    return this.propose({ schemaVersion: 1, operationId: createId("operation"), worldId: s.worldId, branchId: s.branchId, baseRevision: s.revision, label, reads: [], changes: [{ op: "env.set", field, before: before as never, value: value as never }] } as ClientProposal);
  }

  dispose(): void {
    this.endDrag();
    this.disposed = true;
    for (const w of this.waiting.splice(0)) for (const r of w.resolvers) r({ ok: false, kind: "unavailable", message: "Left the world." });
    for (const [id] of this.pending) this.fail(id, { ok: false, kind: "unavailable", message: "Left the world." });
    this.listeners.clear();
    this.undoListeners.clear();
  }
}
