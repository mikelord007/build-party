/**
 * HUD state for the world screen: one external store fed by WorldView events plus pure reducers
 * (feed pinning/expiry, transcript, prompt drafts). React-free and engine-free so it unit-tests in node.
 */
import { createStore, type Store } from "../lib/store";
import type { Target } from "../engine/targets";
import type { UndoState } from "../engine/sources";

export type PanelKind = "settings" | "inspector" | "share" | "history" | "publish" | "behind" | "find" | "look" | null;
export type Tab = "agent" | "team" | "progress";

export interface FeedRow {
  id: string;
  actor: string;
  slot: number;
  what: string;
  at: number;
  /** Pinned rows (running jobs, rows that need the local user) never expire. */
  pinned?: boolean;
}

export interface Message {
  id: string;
  from: "me" | "sandbox" | "system" | "person";
  name?: string;
  slot?: number;
  text: string;
  chips?: string[];
  at: number;
}

export interface HudState {
  ready: boolean;
  progress: { stage: "device" | "terrain" | "objects" | "ready"; fraction: number };
  error: string | null;
  mode: "build" | "play";
  tool: "select" | "mark" | "paint" | "group";
  targets: readonly Target[];
  selection: readonly string[];
  undo: UndoState;
  feed: readonly FeedRow[];
  feedPaused: boolean;
  tab: Tab;
  promptCollapsed: boolean;
  transcriptOpen: boolean;
  agentMessages: readonly Message[];
  teamMessages: readonly Message[];
  teamUnread: number;
  drafts: Record<"agent" | "team", string>;
  draftKept: boolean;
  panel: PanelKind;
  menuOpen: boolean;
  controlsOpen: boolean;
  hudHidden: boolean;
  pointerLocked: boolean;
  lockPill: boolean;
  flying: boolean;
  saved: { revision: number; at: number };
  coach: boolean;
  touch: boolean;
}

export const FEED_VISIBLE = 3;
export const FEED_TTL_MS = 6000;

export function initialHud(opts: { mode?: "build" | "play"; firstVisit?: boolean; touch?: boolean } = {}): HudState {
  const mode = opts.mode ?? "build";
  return {
    ready: false,
    progress: { stage: "device", fraction: 0 },
    error: null,
    mode,
    tool: "select",
    targets: [],
    selection: [],
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    feed: [],
    feedPaused: false,
    tab: mode === "play" ? "team" : "agent",
    promptCollapsed: mode === "play",
    transcriptOpen: false,
    agentMessages: [],
    teamMessages: [],
    teamUnread: 0,
    drafts: { agent: "", team: "" },
    draftKept: false,
    panel: null,
    menuOpen: false,
    controlsOpen: opts.firstVisit ?? false,
    hudHidden: false,
    pointerLocked: false,
    lockPill: false,
    flying: false,
    saved: { revision: 0, at: Date.now() },
    coach: opts.firstVisit ?? false,
    touch: opts.touch ?? false,
  };
}

export function createHudStore(init: HudState): Store<HudState> {
  return createStore(init);
}

/** Add a feed row (newest last). Same id replaces the row in place. */
export function feedPush(feed: readonly FeedRow[], row: FeedRow): FeedRow[] {
  const i = feed.findIndex((r) => r.id === row.id);
  if (i >= 0) {
    const next = feed.slice();
    next[i] = row;
    return next;
  }
  return [...feed, row].slice(-20);
}

/** Drop unpinned rows older than the TTL, unless the feed is paused (hover/focus). */
export function feedPrune(feed: readonly FeedRow[], now: number, paused: boolean): readonly FeedRow[] {
  if (paused) return feed;
  const next = feed.filter((r) => r.pinned || now - r.at < FEED_TTL_MS);
  return next.length === feed.length ? feed : next;
}

/** Rows to show: pinned first, then the newest others, max 3. */
export function feedVisible(feed: readonly FeedRow[]): FeedRow[] {
  const pinned = feed.filter((r) => r.pinned);
  const others = feed.filter((r) => !r.pinned);
  return [...pinned, ...others.slice(-Math.max(0, FEED_VISIBLE - pinned.length))].slice(0, FEED_VISIBLE);
}

/**
 * Escape ladder in the prompt field (spec 4.1 rule 6): one step per press. Returns the step taken.
 * Escape never clears text.
 */
export function promptEscape(s: Pick<HudState, "transcriptOpen">, popoverOpen: boolean): "closePopover" | "collapseTranscript" | "toWalk" {
  if (popoverOpen) return "closePopover";
  if (s.transcriptOpen) return "collapseTranscript";
  return "toWalk";
}

/** Escape in the world (walk) context when a HUD panel is open closes the panel first. */
export function panelEscape(s: Pick<HudState, "panel" | "menuOpen">): "closeMenu" | "closePanel" | "none" {
  if (s.menuOpen) return "closeMenu";
  if (s.panel) return "closePanel";
  return "none";
}

export function savedLine(saved: HudState["saved"], now: number): string {
  const s = Math.round((now - saved.at) / 1000);
  const rel = s < 45 ? "just now" : s < 3600 ? `${Math.round(s / 60)} minutes ago` : `${Math.round(s / 3600)} hours ago`;
  return `Saved ${rel}. Revision ${saved.revision}.`;
}
