import { describe, expect, it } from "vitest";
import type { GalleryCardDto, LineageNodeDto } from "@buildparty/protocol";
import {
  GALLERY_INITIAL,
  cardLabel,
  coverInitial,
  emptyWorldTitle,
  remixedFromPrivate,
  coverTone,
  COVER_TONES,
  elapsedCopy,
  flattenLineage,
  galleryReducer,
  lineageItemLabel,
  pathToCurrent,
  playedCopy,
  publishedWorlds,
  relationOf,
  remixedCopy,
  treeMove,
  visibleChildren,
} from "./model";

const card = (id: string, over: Partial<GalleryCardDto> = {}): GalleryCardDto => ({
  releaseId: id,
  title: `Game ${id}`,
  creatorName: "Ana",
  thumbnail: null,
  playCount: 0,
  currentPlayers: 0,
  remixAllowed: false,
  publishedAt: "2026-12-01T10:00:00.000Z",
  play: { ticketUrl: `/api/releases/${id}/room-ticket` },
  ...over,
});

const node = (title: string, over: Partial<LineageNodeDto> = {}): LineageNodeDto => ({
  worldId: `wld_${title}`,
  title,
  redacted: false,
  kind: "fork",
  from: { revision: 3, revisionId: null, releaseId: null, checkpointId: null },
  releases: [],
  creatorName: "Ana",
  current: false,
  children: [],
  ...over,
});

describe("copy", () => {
  it("counts plays and remixes only when there are some", () => {
    expect(playedCopy(0)).toBeNull();
    expect(playedCopy(1)).toBe("Played 1 time");
    expect(playedCopy(12)).toBe("Played 12 times");
    expect(remixedCopy(0)).toBeNull();
    expect(remixedCopy(undefined)).toBeNull();
    expect(remixedCopy(2)).toBe("Remixed 2 times");
  });
  it("names a card per spec 7.7", () => {
    expect(cardLabel(card("a"))).toBe("Game a by Ana.");
    expect(cardLabel(card("a", { currentPlayers: 3, playCount: 9 }))).toBe("Game a by Ana. 3 playing now. Played 9 times.");
  });
  it("words elapsed time", () => {
    expect(elapsedCopy(0)).toBe("0 seconds");
    expect(elapsedCopy(1.7)).toBe("1 second");
    expect(elapsedCopy(42)).toBe("42 seconds");
    expect(elapsedCopy(65)).toBe("1 min 05 s");
  });
});

describe("cover placeholder", () => {
  it("takes the first letter or digit", () => {
    expect(coverInitial("castle siege")).toBe("C");
    expect(coverInitial("  \"élan\" race")).toBe("É");
    expect(coverInitial("3 kings")).toBe("3");
    expect(coverInitial("!!!")).toBe("");
  });
  it("picks a stable brand tone per id", () => {
    expect(coverTone("rel_1")).toBe(coverTone("rel_1"));
    expect(COVER_TONES).toContain(coverTone("rel_2"));
    const tones = new Set(Array.from({ length: 40 }, (_, i) => coverTone(`rel_${i}`)));
    expect(tones.size).toBeGreaterThan(1);
  });
});

describe("my worlds", () => {
  it("marks worlds with a live release, widest visibility first", () => {
    const m = publishedWorlds([
      { worldId: "w1", visibility: "link", unpublishedAt: null },
      { worldId: "w1", visibility: "public", unpublishedAt: null },
      { worldId: "w1", visibility: "private", unpublishedAt: null },
      { worldId: "w2", visibility: "public", unpublishedAt: "2026-12-02T00:00:00.000Z" },
    ]);
    expect(m.get("w1")).toBe("public");
    expect(m.has("w2")).toBe(false);
  });
});

describe("gallery paging", () => {
  it("loads, appends without duplicates and keeps cards when Load more fails", () => {
    let s = galleryReducer(GALLERY_INITIAL, { type: "page", cards: [card("a"), card("b")], nextCursor: "c1", append: false });
    expect(s.status).toBe("ready");
    s = galleryReducer(s, { type: "loadMore" });
    expect(s.more).toBe(true);
    expect(galleryReducer(s, { type: "loadMore" })).toBe(s); // no double request
    const failed = galleryReducer(s, { type: "fail", append: true });
    expect(failed.cards).toHaveLength(2);
    expect(failed.moreError).toBe(true);
    expect(failed.more).toBe(false);
    s = galleryReducer(s, { type: "page", cards: [card("b"), card("c")], nextCursor: null, append: true });
    expect(s.cards.map((c) => c.releaseId)).toEqual(["a", "b", "c"]);
    expect(s.nextCursor).toBeNull();
    expect(galleryReducer(s, { type: "loadMore" })).toBe(s); // nothing more to load
  });
  it("shows the error state when the first page fails", () => {
    expect(galleryReducer(GALLERY_INITIAL, { type: "fail", append: false }).status).toBe("error");
    expect(galleryReducer({ ...GALLERY_INITIAL, status: "error" }, { type: "load" })).toEqual(GALLERY_INITIAL);
  });
});

describe("lineage", () => {
  // origin -> private parent (redacted) -> this world -> 5 remixes; origin also has 4 other forks
  const here = node("here", { current: true, kind: "remix", children: ["r1", "r2", "r3", "r4", "r5"].map((t) => node(t, { kind: "remix" })) });
  const priv = node("Private world", { worldId: null, redacted: true, creatorName: null, children: [here] });
  const root = node("origin", { kind: "origin", from: null, children: [node("s1"), node("s2"), node("s3"), priv, node("s4")] });

  it("finds the path to the current world", () => {
    expect(pathToCurrent(root)).toEqual(["0", "0.3", "0.3.0"]);
    expect(pathToCurrent(node("x"))).toEqual([]);
  });

  it("names relations and items", () => {
    const path = pathToCurrent(root);
    expect(relationOf(root, "0", path)).toBe("original");
    expect(relationOf(priv, "0.3", path)).toBe("parent");
    expect(relationOf(here, "0.3.0", path)).toBe("this world");
    expect(relationOf(here.children[0]!, "0.3.0.0", path)).toBe("remix");
    expect(relationOf(root.children[0]!, "0.0", path)).toBe("fork");
    expect(lineageItemLabel(root, "original")).toBe("origin by Ana, original");
    expect(lineageItemLabel(priv, "parent")).toBe("Private world, parent");
  });

  it("keeps ancestors visible and collapses other siblings beyond 3", () => {
    const onPath = new Set(pathToCurrent(root));
    const v = visibleChildren(root, "0", onPath, new Set());
    expect(v.shown.map((c) => c.node.title)).toEqual(["s1", "s2", "Private world"]);
    expect(v.hidden).toBe(2);
    expect(visibleChildren(root, "0", onPath, new Set(["0"])).hidden).toBe(0);
  });

  it("flattens in visible order with +n more rows that expand", () => {
    const rows = flattenLineage(root);
    expect(rows.map((r) => (r.type === "node" ? r.node.title : r.label))).toEqual(["origin", "s1", "s2", "Private world", "here", "r1", "r2", "r3", "Show 2 more", "Show 2 more"]);
    const more = rows.filter((r) => r.type === "more");
    expect(more.map((r) => r.parentKey)).toEqual(["0.3.0", "0"]);
    const open = flattenLineage(root, new Set(["0.3.0"]));
    expect(open.filter((r) => r.type === "node" && r.depth === 3)).toHaveLength(5);
    expect(open.filter((r) => r.type === "more")).toHaveLength(1);
  });

  it("moves focus like a WAI-ARIA tree", () => {
    const rows = flattenLineage(root);
    expect(treeMove(rows, "0", "ArrowDown")).toBe("0.0");
    expect(treeMove(rows, "0.0", "ArrowUp")).toBe("0");
    expect(treeMove(rows, "0", "ArrowRight")).toBe("0.0");
    expect(treeMove(rows, "0.3.0", "ArrowLeft")).toBe("0.3");
    expect(treeMove(rows, "0", "ArrowLeft")).toBeNull();
    expect(treeMove(rows, "0", "End")).toBe("0+more");
    expect(treeMove(rows, "0+more", "Home")).toBe("0");
    expect(treeMove(rows, "0.0", "ArrowRight")).toBeNull();
  });
});

describe("names and credits", () => {
  it("names empty worlds after their maker", () => {
    expect(emptyWorldTitle("Maya")).toBe("Maya's island");
    expect(emptyWorldTitle("Jonas")).toBe("Jonas' island");
    expect(emptyWorldTitle("  ")).toBe("Empty island");
    expect(emptyWorldTitle("Guest")).toBe("Empty island");
  });
  it("spots a private remix source", () => {
    expect(remixedFromPrivate({ releaseId: null, worldId: null, title: "Private world" })).toBe(true);
    expect(remixedFromPrivate({ releaseId: "rel_1", worldId: null, title: "Castle siege" })).toBe(false);
  });
});
