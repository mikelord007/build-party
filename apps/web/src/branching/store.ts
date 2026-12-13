/**
 * Per-session UI state for milestone 6 (which branching panel is open, the isolated scene being
 * shown) plus the importer-side attribution notes. One store per live NetSession.
 */
import type { Entity, WorldState } from "@buildparty/protocol";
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
 * The server records imports at world level (lineage + revision label), not on each entity, so the
 * importer's client remembers which roots came from where to show the credit on selection.
 */
export interface Attribution {
  importId: string;
  rootIds: string[];
  title: string;
  creatorName: string | null;
  sourceWorldId: string | null;
  at: number;
}

const KEY = (worldId: string) => `bp.imports.${worldId}`;

export function loadAttributions(worldId: string): Attribution[] {
  try {
    const raw = localStorage.getItem(KEY(worldId));
    const list = raw ? (JSON.parse(raw) as Attribution[]) : [];
    return Array.isArray(list) ? list.filter((a) => a && Array.isArray(a.rootIds)) : [];
  } catch {
    return [];
  }
}

export const attributionVersion = createStore(0);

export function rememberAttribution(worldId: string, a: Attribution): void {
  try {
    const list = loadAttributions(worldId).filter((x) => x.importId !== a.importId);
    list.push(a);
    localStorage.setItem(KEY(worldId), JSON.stringify(list.slice(-100)));
    attributionVersion.set((n) => n + 1);
  } catch {
    /* storage unavailable: the revision label still credits the source */
  }
}

/** The import credit for an entity (or any of its ancestors). */
export function attributionFor(list: readonly Attribution[], state: WorldState, id: string): Attribution | null {
  let cur: string | null = id;
  for (let guard = 0; cur && guard < 64; guard++) {
    const hit = list.find((a) => a.rootIds.includes(cur!));
    if (hit) return hit;
    cur = state.entities[cur]?.parent ?? null;
  }
  return null;
}
