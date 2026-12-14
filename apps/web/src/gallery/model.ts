/**
 * Pure helpers for the gallery, play page, remix and lineage UI (no React, no DOM): copy for counts,
 * cover placeholders, the gallery paging reducer and the lineage tree flattening / collapse rules.
 */
import type { GalleryCardDto, GalleryCardExtDto, LineageNodeDto, ReleaseDto } from "@buildparty/protocol";

// ------------------------------------------------------------------------------------- copy

/** "1 time" / "4 times". */
export function times(n: number): string {
  return n === 1 ? "1 time" : `${n} times`;
}

/** "Played 4 times", or null when nobody has played yet. */
export function playedCopy(n: number): string | null {
  return n > 0 ? `Played ${times(n)}` : null;
}

/** "Remixed 2 times", or null under 1 (spec 7.7: shown when over 0). */
export function remixedCopy(n: number | null | undefined): string | null {
  return typeof n === "number" && n > 0 ? `Remixed ${times(n)}` : null;
}

/** Card accessible name (spec 7.7): "{title} by {creator}. {n} playing now. Played {n} times." */
export function cardLabel(card: Pick<GalleryCardDto, "title" | "creatorName" | "currentPlayers" | "playCount">): string {
  const parts = [`${card.title} by ${card.creatorName}.`];
  if (card.currentPlayers > 0) parts.push(`${card.currentPlayers} playing now.`);
  const played = playedCopy(card.playCount);
  if (played) parts.push(`${played}.`);
  return parts.join(" ");
}

/** True when a release's "remixed from" source is a private (redacted) world: no link, no real title. */
export function remixedFromPrivate(from: { releaseId: string | null; worldId: string | null; title: string }): boolean {
  return (!from.releaseId && !from.worldId) || from.title.trim().toLowerCase() === "private world";
}

/** Default title for a new empty world (review P2-11): "{name}'s island", "Empty island" without a name. */
export function emptyWorldTitle(name: string | null | undefined): string {
  const n = (name ?? "").trim();
  if (!n || n.toLowerCase() === "guest") return "Empty island";
  return `${n}${/s$/i.test(n) ? "'" : "'s"} island`.slice(0, 80);
}

/** "4 seconds" style elapsed time for honest, indeterminate progress. */
export function elapsedCopy(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return s === 1 ? "1 second" : `${s} seconds`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m} min ${r.toString().padStart(2, "0")} s`;
}

// ------------------------------------------------------------------------------------ covers

/** The first letter or digit of a title, upper-cased, for the placeholder cover ("" when none). */
export function coverInitial(title: string): string {
  const m = /[\p{L}\p{N}]/u.exec(title);
  return m ? m[0].toLocaleUpperCase() : "";
}

/** Brand tones a placeholder cover may use (token names from tokens.css, no new colours). */
export const COVER_TONES = ["coral", "teal", "violet", "gold"] as const;
export type CoverTone = (typeof COVER_TONES)[number];

/** A stable tone for an id (same id, same cover). */
export function coverTone(seed: string): CoverTone {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return COVER_TONES[(h >>> 0) % COVER_TONES.length]!;
}

// --------------------------------------------------------------------------------- my worlds

/** Worlds with a live (not unpublished) release, mapped to the widest visibility published. */
export function publishedWorlds(releases: readonly Pick<ReleaseDto, "worldId" | "visibility" | "unpublishedAt">[]): Map<string, ReleaseDto["visibility"]> {
  const rank = { private: 0, link: 1, public: 2 } as const;
  const out = new Map<string, ReleaseDto["visibility"]>();
  for (const r of releases) {
    if (r.unpublishedAt) continue;
    const had = out.get(r.worldId);
    if (!had || rank[r.visibility] > rank[had]) out.set(r.worldId, r.visibility);
  }
  return out;
}

// ------------------------------------------------------------------------------ gallery paging

/** A gallery card; `remixCount` / `remixedFrom` are additive (absent from older servers). */
export type GalleryCardView = GalleryCardDto & Partial<Pick<GalleryCardExtDto, "remixCount" | "remixedFrom">>;

export interface GalleryState {
  status: "loading" | "ready" | "error";
  cards: GalleryCardView[];
  nextCursor: string | null;
  /** A "Load more" request is in flight. */
  more: boolean;
  /** The last "Load more" failed (the cards already shown stay). */
  moreError: boolean;
}

export type GalleryAction =
  | { type: "load" }
  | { type: "loadMore" }
  | { type: "page"; cards: GalleryCardView[]; nextCursor: string | null; append: boolean }
  | { type: "fail"; append: boolean };

export const GALLERY_INITIAL: GalleryState = { status: "loading", cards: [], nextCursor: null, more: false, moreError: false };

export function galleryReducer(s: GalleryState, a: GalleryAction): GalleryState {
  switch (a.type) {
    case "load":
      return GALLERY_INITIAL;
    case "loadMore":
      return s.status === "ready" && s.nextCursor && !s.more ? { ...s, more: true, moreError: false } : s;
    case "page": {
      if (!a.append) return { status: "ready", cards: a.cards, nextCursor: a.nextCursor, more: false, moreError: false };
      const seen = new Set(s.cards.map((c) => c.releaseId));
      return { status: "ready", cards: [...s.cards, ...a.cards.filter((c) => !seen.has(c.releaseId))], nextCursor: a.nextCursor, more: false, moreError: false };
    }
    case "fail":
      return a.append ? { ...s, more: false, moreError: true } : { ...GALLERY_INITIAL, status: "error" };
  }
}

// ----------------------------------------------------------------------------------- lineage

export type Relation = "original" | "parent" | "this world" | "remix" | "fork";

/** How many children of a node show before the rest collapse into "+{n} more" (spec 7.8). */
export const LINEAGE_LIMIT = 3;

/** Keys address nodes by position: the root is "0", its second child "0.1", and so on. */
export function childKey(parent: string, index: number): string {
  return `${parent}.${index}`;
}

/** Keys from the root to the current world, inclusive (empty when no node is marked current). */
export function pathToCurrent(root: LineageNodeDto): string[] {
  const walk = (n: LineageNodeDto, key: string): string[] | null => {
    if (n.current) return [key];
    for (let i = 0; i < n.children.length; i++) {
      const p = walk(n.children[i]!, childKey(key, i));
      if (p) return [key, ...p];
    }
    return null;
  };
  return walk(root, "0") ?? [];
}

/** The relation word of a node to the current world (spec 7.8 accessible names). */
export function relationOf(node: LineageNodeDto, key: string, path: readonly string[]): Relation {
  if (node.current) return "this world";
  if (key === "0" || node.kind === "origin") return "original";
  if (path.length >= 2 && path[path.length - 2] === key) return "parent";
  return node.kind;
}

/** "{title} by {creator}, {relation}" (redacted nodes have no creator: "Private world, parent"). */
export function lineageItemLabel(node: LineageNodeDto, relation: Relation): string {
  return node.creatorName && !node.redacted ? `${node.title} by ${node.creatorName}, ${relation}` : `${node.title}, ${relation}`;
}

/** Plain word for a node's kind in the popover. */
export function kindCopy(kind: LineageNodeDto["kind"]): string {
  return kind === "origin" ? "Original world" : kind === "remix" ? "Remix" : "Fork";
}

/**
 * The children of `node` that are shown. Ancestors of the current world are always shown (the chain
 * is never broken); other children fill up to `limit` in order; the rest are hidden behind
 * "+{n} more" until the node is expanded.
 */
export function visibleChildren(node: LineageNodeDto, key: string, onPath: ReadonlySet<string>, expanded: ReadonlySet<string>, limit = LINEAGE_LIMIT): { shown: { node: LineageNodeDto; key: string; index: number }[]; hidden: number } {
  const all = node.children.map((n, index) => ({ node: n, key: childKey(key, index), index }));
  if (expanded.has(key) || all.length <= limit) return { shown: all, hidden: 0 };
  const pinned = all.filter((c) => onPath.has(c.key)).length;
  let room = Math.max(0, limit - pinned);
  const shown = all.filter((c) => {
    if (onPath.has(c.key)) return true;
    if (room > 0) {
      room -= 1;
      return true;
    }
    return false;
  });
  return { shown, hidden: all.length - shown.length };
}

export type LineageRow =
  | { type: "node"; key: string; parentKey: string | null; depth: number; node: LineageNodeDto; relation: Relation; label: string; childKeys: string[] }
  | { type: "more"; key: string; parentKey: string; depth: number; count: number; label: string };

/** The tree in visible (pre-)order: the keyboard order of the treeitems and the compact list. */
export function flattenLineage(root: LineageNodeDto, expanded: ReadonlySet<string> = new Set(), limit = LINEAGE_LIMIT): LineageRow[] {
  const path = pathToCurrent(root);
  const onPath = new Set(path);
  const rows: LineageRow[] = [];
  const walk = (n: LineageNodeDto, key: string, parentKey: string | null, depth: number) => {
    const relation = relationOf(n, key, path);
    const { shown, hidden } = visibleChildren(n, key, onPath, expanded, limit);
    const childKeys = shown.map((c) => c.key);
    if (hidden > 0) childKeys.push(moreKey(key));
    rows.push({ type: "node", key, parentKey, depth, node: n, relation, label: lineageItemLabel(n, relation), childKeys });
    for (const c of shown) walk(c.node, c.key, key, depth + 1);
    if (hidden > 0) rows.push({ type: "more", key: moreKey(key), parentKey: key, depth: depth + 1, count: hidden, label: `Show ${hidden} more` });
  };
  walk(root, "0", null, 0);
  return rows;
}

export function moreKey(parentKey: string): string {
  return `${parentKey}+more`;
}

/** Keyboard movement in a tree (WAI-ARIA tree pattern): returns the key to focus, or null to stay. */
export function treeMove(rows: readonly LineageRow[], current: string, key: string): string | null {
  const i = rows.findIndex((r) => r.key === current);
  if (i < 0) return rows[0]?.key ?? null;
  const row = rows[i]!;
  switch (key) {
    case "ArrowDown":
      return rows[i + 1]?.key ?? null;
    case "ArrowUp":
      return rows[i - 1]?.key ?? null;
    case "Home":
      return rows[0]?.key ?? null;
    case "End":
      return rows[rows.length - 1]?.key ?? null;
    case "ArrowRight":
      return row.type === "node" ? (row.childKeys[0] ?? null) : null;
    case "ArrowLeft":
      return row.parentKey;
    default:
      return null;
  }
}
