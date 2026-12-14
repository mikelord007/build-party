/**
 * Per-session UI state for milestone 6 (which branching panel is open, the isolated scene being
 * shown) plus the import credits the server records per entity. One store per live NetSession.
 */
import type { Entity, EntityImportAttribution, WorldState } from "@buildparty/protocol";
import type { ReactNode } from "react";
import { createStore, type Store } from "../lib/store";
import type { NetSession } from "../net/session";
import { releaseIdOfClient } from "./api";

export type BranchPanel =
  | null
  | { kind: "save"; revision?: number }
  | { kind: "fork"; saveId?: string; revision?: number; label?: string }
  | { kind: "import" };

/** A read-only scene shown over the live world (visit, compare, alternative preview). */
export interface SceneRequest {
  kind: "visit" | "compare" | "alternative";
  /** Banner headline ("You're visiting “Before the moat”"). */
  title: string;
  /** Banner second line. */
  detail: string;
  state: WorldState;
  /** Outlines: added (success colour) and changed (warning colour). */
  highlight?: { added: readonly string[]; changed: readonly string[] };
  /** Ghosts drawn in the scene (removed things, in a compare). */
  ghosts?: readonly Entity[];
  /** Frame these bounds when ready. */
  focus?: { min: number[]; max: number[] } | null;
  /** Extra banner actions (Restore this, Choose this one). */
  actions?: ReactNode;
  /** Side list (compare changes). */
  aside?: ReactNode;
  /** Called when the scene closes ("Back to now", Esc). */
  onExit?: () => void;
}

export interface BranchingUi {
  panel: BranchPanel;
  scene: SceneRequest | null;
}

const stores = new WeakMap<NetSession, Store<BranchingUi>>();

export function branchingStore(net: NetSession): Store<BranchingUi> {
  let s = stores.get(net);
  if (!s) {
    s = createStore<BranchingUi>({ panel: null, scene: null });
    stores.set(net, s);
  }
  return s;
}

export function openPanel(net: NetSession, panel: BranchPanel): void {
  branchingStore(net).set((s) => ({ ...s, panel }));
}

export function showScene(net: NetSession, scene: SceneRequest | null): void {
  const st = branchingStore(net);
  const prev = st.get().scene;
  st.set((s) => ({ ...s, scene }));
  if (prev && prev !== scene) prev.onExit?.();
}

/** A published game's room (the play page): play only, no history, fork or publish. */
export function isReleaseSession(net: NetSession | null | undefined): boolean {
  return !!net && releaseIdOfClient(net.api) !== null;
}

// --------------------------------------------------------------------------------- attribution

/**
 * Import credit for one entity ("From “Theo's experiment”"), from the server's per-entity import
 * attribution (`GET /api/worlds/:worldId/imports`, descendants included). `title` is null when the
 * caller may not see the source's name.
 */
export interface Attribution {
  importId: string;
  title: string | null;
  importedBy: string | null;
  sourceWorldId: string | null;
  sourceReleaseId: string | null;
  at: number;
}

interface CreditCache {
  branchId: string;
  /** Revision the list was loaded at (refetch when the world moves on). */
  revision: number;
  loadedAt: number;
  byEntity: Record<string, Attribution>;
}

/** Credits per world (in memory; the server is the source of truth). */
export const attributionStore = createStore<Record<string, CreditCache>>({});
/** Bumped whenever credits change (kept for components that subscribe to a version). */
export const attributionVersion = createStore(0);

/** Server rows -> credits by entity id (newest row wins when an entity appears twice). */
export function creditsFromServer(rows: readonly EntityImportAttribution[]): Record<string, Attribution> {
  const out: Record<string, Attribution> = {};
  for (const r of [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    out[r.entityId] = { importId: r.importId, title: r.sourceTitle, importedBy: r.importedBy?.displayName ?? null, sourceWorldId: r.sourceWorldId, sourceReleaseId: r.sourceReleaseId, at: Date.parse(r.at) || 0 };
  }
  return out;
}

export function setCredits(worldId: string, branchId: string, revision: number, byEntity: Record<string, Attribution>): void {
  attributionStore.set((s) => ({ ...s, [worldId]: { branchId, revision, loadedAt: Date.now(), byEntity } }));
  attributionVersion.set((n) => n + 1);
}

/** Credits known for a world (empty until loaded). */
export function loadAttributions(worldId: string): Record<string, Attribution> {
  return attributionStore.get()[worldId]?.byEntity ?? {};
}

/** Right after an import applies: credit its entities at once, until the server list reloads. */
export function rememberAttribution(worldId: string, entityIds: readonly string[], a: Attribution): void {
  const cur = attributionStore.get()[worldId];
  const byEntity = { ...(cur?.byEntity ?? {}) };
  for (const id of entityIds) byEntity[id] = a;
  attributionStore.set((s) => ({ ...s, [worldId]: { branchId: cur?.branchId ?? "", revision: cur?.revision ?? -1, loadedAt: cur?.loadedAt ?? 0, byEntity } }));
  attributionVersion.set((n) => n + 1);
}

/** Is the cached list stale for this revision (and not fetched in the last `minMs`)? */
export function creditsStale(worldId: string, branchId: string, revision: number, now = Date.now(), minMs = 3000): boolean {
  const c = attributionStore.get()[worldId];
  if (!c || c.branchId !== branchId) return true;
  return c.revision < revision && now - c.loadedAt >= minMs;
}

/** The import credit for an entity (or any of its ancestors). */
export function attributionFor(byEntity: Readonly<Record<string, Attribution>>, state: WorldState, id: string): Attribution | null {
  let cur: string | null = id;
  for (let guard = 0; cur && guard < 64; guard++) {
    const hit = byEntity[cur];
    if (hit) return hit;
    cur = state.entities[cur]?.parent ?? null;
  }
  return null;
}
