/**
 * In-memory WorldSource + EditSink for the offline sandbox. Every edit goes through the protocol
 * engine exactly as the server will run it: `attribute` → `applyProposalLogged` → `recordOperation`,
 * with per-user undo/redo planned by `planUndo` / `planRedo`. Nothing here talks to a network.
 */
import {
  type Actor,
  type AppliedOperation,
  type ClientProposal,
  DEFAULT_ENVIRONMENT,
  DEFAULT_TERRAIN,
  type EntityContent,
  type Environment,
  type OperationLog,
  type Proposal,
  type UndoStacks,
  type WorldState,
  applyProposalLogged,
  attribute,
  createId,
  createOperationLog,
  createUndoStacks,
  createWorldState,
  getEntity,
  planRedo,
  planUndo,
  recordOperation,
  userStack,
  worldBounds,
} from "@buildparty/protocol";
import type { EditResult, EditSink, InstanceBatch, UndoState, WorldEvent, WorldSnapshot, WorldSource } from "../engine/sources";
import type { WalkerObstacle } from "./walker";

export interface LocalWorldOptions {
  worldId?: string;
  userId: string;
  role?: Actor["role"];
  environment?: Partial<Environment>;
}

const SEED_USER = "usr_sandbox_seed";

export class LocalWorld implements WorldSource, EditSink {
  private state: WorldState;
  private log: OperationLog = createOperationLog();
  private stacks: UndoStacks = createUndoStacks(50);
  private batches = new Map<string, InstanceBatch>();
  private readonly listeners = new Set<(e: WorldEvent) => void>();
  private readonly undoListeners = new Set<(s: UndoState) => void>();
  private obstacleCache: { revision: number; list: WalkerObstacle[] } | null = null;
  readonly userId: string;
  private readonly role: Actor["role"];
  /** Applied operations in order (for "Behind the world" and tests). */
  readonly history: AppliedOperation[] = [];

  constructor(opts: LocalWorldOptions) {
    this.userId = opts.userId;
    this.role = opts.role ?? "owner";
    this.state = createWorldState({
      worldId: opts.worldId ?? "wld_sandbox",
      terrain: DEFAULT_TERRAIN,
      environment: { ...DEFAULT_ENVIRONMENT, ...opts.environment },
    });
  }

  /** Seed fixture content as a system user (not on the local user's undo stack). */
  seed(entities: readonly EntityContent[], batches: readonly InstanceBatch[]): void {
    if (entities.length > 0) {
      const p: Proposal = {
        schemaVersion: 1,
        operationId: createId("operation"),
        worldId: this.state.worldId,
        branchId: this.state.branchId,
        baseRevision: this.state.revision,
        label: "Sandbox fixture",
        reads: [],
        changes: entities.map((entity) => ({ op: "add" as const, entity })),
      };
      const r = applyProposalLogged(this.state, this.log, attribute(p, { userId: SEED_USER, role: "owner", via: "manual" }), { timestamp: Date.now() });
      if (!r.ok) throw new Error(`fixture rejected: ${JSON.stringify(r).slice(0, 400)}`);
      this.state = r.state;
      this.log = r.log;
    }
    for (const b of batches) this.batches.set(b.batchId, b);
  }

  get worldState(): WorldState {
    return this.state;
  }

  // ------------------------------------------------------------------------------- WorldSource

  snapshot(): WorldSnapshot {
    return {
      worldId: this.state.worldId,
      branchId: this.state.branchId,
      revision: this.state.revision,
      terrain: { descriptor: this.state.terrain.descriptor, edits: this.state.terrain.edits },
      environment: this.state.environment,
      entities: Object.values(this.state.entities),
      instanceBatches: [...this.batches.values()],
    };
  }

  subscribe(listener: (event: WorldEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: WorldEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  // ------------------------------------------------------------------------------- EditSink

  context(): { worldId: string; branchId: string; baseRevision: number; userId: string } {
    return { worldId: this.state.worldId, branchId: this.state.branchId, baseRevision: this.state.revision, userId: this.userId };
  }

  async propose(proposal: ClientProposal): Promise<EditResult> {
    return this.applyAttributed(attribute(proposal as Proposal, this.actor()));
  }

  private actor(): Actor {
    return { userId: this.userId, role: this.role, via: "manual" };
  }

  private applyAttributed(p: ReturnType<typeof attribute>): EditResult {
    const prev = this.state;
    const r = applyProposalLogged(this.state, this.log, p, { timestamp: Date.now() });
    if (!r.ok) {
      if (r.kind === "invalid") {
        const first = r.errors[0] as unknown as { message?: string } | undefined;
        return { ok: false, kind: "invalid", message: first?.message ?? "That change isn't valid.", detail: r.errors };
      }
      return { ok: false, kind: "conflict", message: "Someone changed this first.", detail: r.report };
    }
    this.state = r.state;
    this.log = r.log;
    if (r.duplicate) return { ok: true, revision: this.state.revision, operationId: r.applied.operationId, label: r.applied.label };
    this.stacks = recordOperation(this.stacks, r.applied);
    this.history.push(r.applied);
    this.emitRecords(prev, r.applied);
    this.emit({ type: "revision", revision: this.state.revision });
    const us = this.undoState();
    for (const l of [...this.undoListeners]) l(us);
    return { ok: true, revision: this.state.revision, operationId: r.applied.operationId, label: r.applied.label };
  }

  private emitRecords(prev: WorldState, applied: AppliedOperation): void {
    let envChanged = false;
    let terrainChanged = false;
    const updated = new Set<string>();
    for (const rec of applied.records) {
      switch (rec.op) {
        case "add": {
          const e = getEntity(this.state, rec.entity.id);
          if (e) this.emit({ type: "entity.add", entity: e });
          break;
        }
        case "set":
        case "move":
        case "behaviour.attach":
        case "behaviour.detach":
          updated.add(rec.id);
          break;
        case "delete":
          for (const e of rec.entities) this.emit({ type: "entity.remove", id: e.id, previous: e });
          break;
        case "env.set":
          envChanged = true;
          break;
        case "rules.set":
          break;
        case "terrain.edit":
        case "terrain.revert":
          terrainChanged = true;
          break;
      }
    }
    for (const id of updated) {
      const e = getEntity(this.state, id);
      const before = getEntity(prev, id);
      if (e && before) this.emit({ type: "entity.update", entity: e, previous: before });
    }
    if (envChanged) this.emit({ type: "environment", environment: this.state.environment });
    if (terrainChanged) this.emit({ type: "terrain", edits: this.state.terrain.edits, dirty: null });
  }

  async undo(): Promise<EditResult> {
    const plan = planUndo(this.stacks, this.userId, this.state, this.log, createId("operation"));
    if (!plan.ok) return { ok: false, kind: "nothing", message: "Nothing to undo" };
    return this.applyAttributed(attribute(plan.proposal, this.actor()));
  }

  async redo(): Promise<EditResult> {
    const plan = planRedo(this.stacks, this.userId, this.state, this.log, createId("operation"));
    if (!plan.ok) return { ok: false, kind: "nothing", message: "Nothing to redo" };
    return this.applyAttributed(attribute(plan.proposal, this.actor()));
  }

  undoState(): UndoState {
    const s = userStack(this.stacks, this.userId);
    const u = s.undo[s.undo.length - 1];
    const r = s.redo[s.redo.length - 1];
    return { canUndo: Boolean(u), canRedo: Boolean(r), undoLabel: u?.label ?? null, redoLabel: r?.label ?? null };
  }

  subscribeUndo(listener: (state: UndoState) => void): () => void {
    this.undoListeners.add(listener);
    return () => this.undoListeners.delete(listener);
  }

  /** Sandbox-only environment controls go through the same undoable path (env.set with before). */
  async setEnvironment(field: string, value: unknown, label: string): Promise<EditResult> {
    const before = field.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), this.state.environment);
    const p: ClientProposal = {
      schemaVersion: 1,
      operationId: createId("operation"),
      worldId: this.state.worldId,
      branchId: this.state.branchId,
      baseRevision: this.state.revision,
      label,
      reads: [],
      changes: [{ op: "env.set", field, before: before as never, value: value as never }],
    } as ClientProposal;
    return this.propose(p);
  }

  /** Solid entity boxes for the temporary walker (world AABBs, recomputed per revision). */
  obstacles(): WalkerObstacle[] {
    if (this.obstacleCache?.revision === this.state.revision) return this.obstacleCache.list;
    const list: WalkerObstacle[] = [];
    for (const e of Object.values(this.state.entities)) {
      if (e.collision.mode !== "solid" || e.collision.shape.kind === "none" || e.type === "spawn" || e.tags.includes("hidden")) continue;
      const b = worldBounds(this.state, e.id);
      list.push({ min: b.min, max: b.max });
    }
    this.obstacleCache = { revision: this.state.revision, list };
    return list;
  }
}
