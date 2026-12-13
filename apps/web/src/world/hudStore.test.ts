import { describe, expect, it, vi } from "vitest";
import { createStore } from "../lib/store";
import { FEED_TTL_MS, feedPrune, feedPush, feedVisible, initialHud, panelEscape, promptEscape, savedLine, type FeedRow } from "./hudStore";

const row = (id: string, at: number, pinned = false): FeedRow => ({ id, actor: "Priya", slot: 1, what: `did ${id}`, at, pinned });

describe("createStore", () => {
  it("notifies on change, skips identical values, unsubscribes", () => {
    const s = createStore({ n: 0 });
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.set((v) => ({ n: v.n + 1 }));
    expect(s.get().n).toBe(1);
    const same = s.get();
    s.set(same);
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    s.set({ n: 5 });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("HUD store", () => {
  it("initial state follows the mode (spec 3.6: Play starts collapsed on Team chat)", () => {
    expect(initialHud({ mode: "build" })).toMatchObject({ tab: "agent", promptCollapsed: false });
    expect(initialHud({ mode: "play" })).toMatchObject({ tab: "team", promptCollapsed: true });
    expect(initialHud({ firstVisit: true })).toMatchObject({ controlsOpen: true, coach: true });
  });
  it("feed: max 3 visible, pinned rows first and never expire", () => {
    let feed: FeedRow[] = [];
    feed = feedPush(feed, row("a", 0));
    feed = feedPush(feed, row("job", 0, true));
    feed = feedPush(feed, row("b", 1000));
    feed = feedPush(feed, row("c", 2000));
    feed = feedPush(feed, row("d", 3000));
    const vis = feedVisible(feed);
    expect(vis.map((r) => r.id)).toEqual(["job", "c", "d"]);
    const later = feedPrune(feed, 3000 + FEED_TTL_MS + 1, false);
    expect(later.map((r) => r.id)).toEqual(["job"]);
    expect(feedPrune(feed, 1e9, true)).toBe(feed);
  });
  it("feed: same id updates in place", () => {
    const feed = feedPush([row("a", 0)], { ...row("a", 5), what: "updated" });
    expect(feed).toHaveLength(1);
    expect(feed[0]!.what).toBe("updated");
  });
  it("prompt Escape ladder: popover, then transcript, then walk (never clears text)", () => {
    expect(promptEscape({ transcriptOpen: true }, true)).toBe("closePopover");
    expect(promptEscape({ transcriptOpen: true }, false)).toBe("collapseTranscript");
    expect(promptEscape({ transcriptOpen: false }, false)).toBe("toWalk");
    expect(panelEscape({ panel: "settings", menuOpen: true })).toBe("closeMenu");
    expect(panelEscape({ panel: "settings", menuOpen: false })).toBe("closePanel");
    expect(panelEscape({ panel: null, menuOpen: false })).toBe("none");
  });
  it("saved tooltip copy (spec 3.2)", () => {
    expect(savedLine({ revision: 42, at: 0 }, 10_000)).toBe("Saved just now. Revision 42.");
    expect(savedLine({ revision: 3, at: 0 }, 5 * 60_000)).toBe("Saved 5 minutes ago. Revision 3.");
  });
});
