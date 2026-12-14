/**
 * History for a shared world (spec 7.3): the server's revisions and named saves as one timeline
 * with thumbnails, authors and times; Save as…, Visit (read-only scene), Compare (changes list and
 * highlights), Restore (confirm, makes a new version), Fork World, Name it; and the family tree.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { WorldState } from "@buildparty/protocol";
import type { WorldCtx } from "../world/hud";
import { useStore } from "../lib/store";
import { navigate } from "../lib/router";
import { relativeTime } from "../lib/time";
import { announce } from "../lib/announcer";
import { slotOfColour } from "../net/look";
import { Badge, Button, Dialog, Segmented, Sheet, Swatch, cx, toast } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { branchingApi, branchingErrorCopy, type LineageResult, type RevisionPage, type SaveDto } from "../branching/api";
import { compareItems, compareSummary, removedEntities } from "../branching/model";
import { isReleaseSession, openPanel, showScene } from "../branching/store";
import { type HistoryFilter, type TimelineRow, authorLine, buildTimeline, collapseSmall, filterTimeline, groupByDay } from "./timeline";
import { originLine, originOf } from "./lineage";
import { LineageTree } from "../gallery/LineageTree";
import "../branching/branching.css";

type Tab = "versions" | "family";

export function NetHistoryPanel({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  if (isReleaseSession(ctx.session.net))
    return (
      <Sheet title="History" onClose={onClose} testId="history-panel">
        <p className="empty">This is a published game, so its history stays with its creator. Remix it from its page to get your own copy with a history of its own.</p>
      </Sheet>
    );
  return <NetHistory ctx={ctx} onClose={onClose} />;
}

function NetHistory({ ctx, onClose }: { ctx: WorldCtx; onClose: () => void }) {
  const net = ctx.session.net!;
  const state0 = ctx.session.world.worldState;
  const worldId = state0.worldId;
  const branchId = state0.branchId;
  const me = ctx.person.id;
  const role = useStore(net.role);
  const canEdit = role === "owner" || role === "builder";
  // Restoring a past version is owner-only on the server (403 restoreOwnerOnly).
  const canRestore = role === "owner";
  const committed = useStore(net.world.saved, (s) => s.revision);
  const [tab, setTab] = useState<Tab>("versions");
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [pages, setPages] = useState<RevisionPage[]>([]);
  const [saves, setSaves] = useState<SaveDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [comparePick, setComparePick] = useState<TimelineRow | null>(null);
  const [restoring, setRestoring] = useState<TimelineRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lineage, setLineage] = useState<LineageResult | null>(null);

  const load = useCallback(async () => {
    try {
      const [page, s] = await Promise.all([branchingApi.revisions(worldId, branchId, { limit: 50 }), branchingApi.saves(worldId, branchId)]);
      setPages((old) => [page, ...old.slice(1)]);
      setSaves(s.saves);
      setError(null);
    } catch (e) {
      setError(branchingErrorCopy(e, "Loading history"));
    } finally {
      setLoading(false);
    }
  }, [worldId, branchId]);

  useEffect(() => {
    void load();
  }, [load, committed]);

  useEffect(() => {
    let live = true;
    branchingApi
      .worldLineage(worldId)
      .then((l) => live && setLineage(l))
      .catch(() => live && setLineage(null));
    return () => {
      live = false;
    };
  }, [worldId]);

  const head = pages[0]?.head ?? committed;
  const revisions = useMemo(() => {
    const seen = new Set<number>();
    return pages.flatMap((p) => p.revisions).filter((r) => (seen.has(r.revision) ? false : (seen.add(r.revision), true)));
  }, [pages]);
  const rows = useMemo(() => collapseSmall(buildTimeline(revisions, saves, head)), [revisions, saves, head]);
  // A picture of "now" for the head row when the server has none (not uploaded; this device only).
  const [headPicture, setHeadPicture] = useState<string | null>(null);
  const headNeedsPicture = rows.some((r) => r.isHead && !r.thumbnail) && head === ctx.session.world.worldState.revision;
  useEffect(() => {
    if (!headNeedsPicture) return;
    let live = true;
    let url: string | null = null;
    void ctx.view.captureCover({ width: 320, height: 200 }).then((shot) => {
      if (!live || !shot) return;
      url = URL.createObjectURL(shot.blob);
      setHeadPicture(url);
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
      setHeadPicture(null);
    };
  }, [headNeedsPicture, head, ctx.view]);
  const shown = useMemo(() => filterTimeline(rows, filter, me), [rows, filter, me]);
  const groups = useMemo(() => groupByDay(shown, Date.now()), [shown]);
  const nextBefore = pages[pages.length - 1]?.nextBefore ?? null;
  const origin = lineage ? originOf(lineage.root) : null;

  const loadOlder = async () => {
    if (nextBefore === null) return;
    setBusy("older");
    try {
      const page = await branchingApi.revisions(worldId, branchId, { before: nextBefore, limit: 50 });
      setPages((old) => [...old, page]);
    } catch (e) {
      toast(branchingErrorCopy(e, "Loading older versions"));
    } finally {
      setBusy(null);
    }
  };

  const stateAt = async (r: TimelineRow): Promise<WorldState> => {
    if (r.revision === ctx.session.world.worldState.revision) return ctx.session.world.worldState;
    const snap = await branchingApi.revisionState(worldId, branchId, r.revision);
    return snap.state;
  };

  const visit = async (r: TimelineRow) => {
    setBusy(`visit-${r.revision}`);
    try {
      const st = await stateAt(r);
      const restoreHere = canRestore && !r.isHead;
      showScene(net, {
        kind: "visit",
        title: `You're visiting “${r.title}”`,
        detail: `Version ${r.revision} · ${relativeTime(r.at)}. Nothing you do here changes the world, and only you see it.`,
        state: st,
        actions: restoreHere ? (
          <Button size="sm" onClick={() => setRestoring(r)} data-testid="scene-restore">
            Restore this
          </Button>
        ) : undefined,
      });
    } catch (e) {
      toast(branchingErrorCopy(e, "Visiting that version"));
    } finally {
      setBusy(null);
    }
  };

  const compare = async (a: TimelineRow, b: TimelineRow | "now") => {
    const toRev = b === "now" ? head : b.revision;
    const fromRow = b === "now" ? a : a.revision < b.revision ? a : b;
    const toRow = b === "now" ? null : a.revision < b.revision ? b : a;
    const from = Math.min(fromRow.revision, toRev);
    const to = Math.max(fromRow.revision, toRev);
    if (from === to) {
      toast("Those are the same version.");
      return;
    }
    setBusy("compare");
    setComparePick(null);
    try {
      const [c, fromState, toState] = await Promise.all([
        branchingApi.compare(worldId, branchId, from, to),
        branchingApi.revisionState(worldId, branchId, from).then((s) => s.state),
        to === ctx.session.world.worldState.revision ? Promise.resolve(ctx.session.world.worldState) : branchingApi.revisionState(worldId, branchId, to).then((s) => s.state),
      ]);
      const items = compareItems(c);
      const ghosts = removedEntities(c, fromState);
      // Removed things are drawn as ghosts: their models come from the older revision.
      await net.assets.preload(ghosts, from).catch(() => undefined);
      const toTitle = toRow ? `“${toRow.title}”` : "now";
      const fromTitle = rows.find((x) => x.revision === from)?.title ?? `version ${from}`;
      showScene(net, {
        kind: "compare",
        title: `Comparing “${fromTitle}” with ${toTitle}`,
        detail: `${compareSummary(c)}. Green outlines were added, gold changed, ghosts were removed. Only you see this.`,
        state: toState,
        highlight: { added: c.entities.added.map((x) => x.id), changed: c.entities.changed.map((x) => x.id) },
        ghosts,
        aside: (
          <div className="bp-compare" data-testid="compare-list">
            <h3 className="bp-compare__title">
              Version {from} → {to}
            </h3>
            <p className="bp-compare__summary">{compareSummary(c)}</p>
            {items.length === 0 ? (
              <p className="empty">No things changed between these versions.</p>
            ) : (
              <ul className="bp-compare__list">
                {items.map((i) => (
                  <li key={`${i.change}-${i.id}`} className={cx("bp-compare__item", `is-${i.change}`)} data-change={i.change}>
                    <span className="bp-compare__mark" aria-hidden="true" />
                    <span className="bp-compare__name">{i.name}</span>
                    <span className="bp-compare__detail">{i.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ),
      });
    } catch (e) {
      toast(branchingErrorCopy(e, "Comparing"));
    } finally {
      setBusy(null);
    }
  };

  const restore = async (r: TimelineRow) => {
    setBusy("restore");
    try {
      const res = await branchingApi.restore(worldId, branchId, r.revision);
      setRestoring(null);
      showScene(net, null);
      if (res.restored) {
        const text = `Restored “${r.title}”. That's version ${res.revision} now; the versions in between are still in History.`;
        toast(text, undefined, 7000);
        announce(text);
      } else toast("The world already looks like that version. Nothing changed.");
      void load();
    } catch (e) {
      toast(branchingErrorCopy(e, "Restoring"));
    } finally {
      setBusy(null);
    }
  };

  const fork = (r: TimelineRow) => {
    if (r.isHead) openPanel(net, { kind: "fork" });
    else openPanel(net, { kind: "fork", ...(r.named ? { saveId: r.named.saveId } : { revision: r.revision }), label: r.title });
  };

  const pickRow = (r: TimelineRow) => {
    if (comparePick) {
      if (comparePick.revision !== r.revision) void compare(comparePick, r);
      return;
    }
    setSelected((s) => (s === r.revision ? null : r.revision));
  };

  const rowView = (r: TimelineRow, inner = false) => {
    const on = selected === r.revision && !inner;
    const slot = r.author?.colour ? slotOfColour(r.author.colour) : 1;
    return (
      <div
        key={r.key}
        role="option"
        aria-selected={on}
        tabIndex={0}
        className={cx("history__row", "bp-hrow", on && "is-on", comparePick && "is-picking", inner && "bp-hrow--inner")}
        onClick={() => pickRow(r)}
        onKeyDown={(e) => {
          // Only the row itself: Enter on an action button inside must press that button.
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            pickRow(r);
          }
        }}
        data-testid="history-row"
        data-revision={r.revision}
        data-named={r.named ? "true" : "false"}
        data-via={r.viaAgent ? "agent" : "human"}
      >
        <Thumb row={r} live={r.isHead ? headPicture : null} />
        <span className="history__main">
          <span className="history__title">
            {r.named ? <Icon.Flag size={14} /> : null} {r.title}
            {r.isHead && <span className="bp-now">Now</span>}
          </span>
          {r.named && r.named.label !== r.summary && <span className="bp-hrow__summary">{r.summary}</span>}
          <span className="history__who">
            <Swatch slot={slot} size={16} /> {authorLine(r, me)}
          </span>
          <span className="history__meta">
            <time dateTime={new Date(r.at).toISOString()}>{relativeTime(r.at)}</time> · <span>Version {r.revision}</span>
          </span>
          {r.folded.length > 1 && !inner && (
            <button
              type="button"
              className="linkish bp-hrow__fold"
              aria-expanded={expanded.has(r.key)}
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((s) => {
                  const n = new Set(s);
                  if (n.has(r.key)) n.delete(r.key);
                  else n.add(r.key);
                  return n;
                });
              }}
            >
              {expanded.has(r.key) ? "Hide" : "Show"} {r.folded.length} small changes
            </button>
          )}
        </span>
        {on && (
          <span className="history__actions" onClick={(e) => e.stopPropagation()}>
            <Button size="sm" busy={busy === `visit-${r.revision}`} onClick={() => void visit(r)} data-testid="history-visit">
              Visit
            </Button>
            <Button size="sm" onClick={() => setComparePick(r)} data-testid="history-compare">
              Compare
            </Button>
            {canRestore && !r.isHead && (
              <Button size="sm" onClick={() => setRestoring(r)} data-testid="history-restore">
                Restore
              </Button>
            )}
            <Button size="sm" onClick={() => fork(r)} data-testid="history-fork">
              Fork World
            </Button>
            {canEdit && !r.named && (
              <Button size="sm" onClick={() => openPanel(net, { kind: "save", revision: r.revision })} data-testid="history-name">
                Name it
              </Button>
            )}
            {canEdit && !canRestore && !r.isHead && (
              <span className="bp-fine" data-testid="history-restore-owner-only">
                Only the owner can restore a version. You can visit it, name it or fork it.
              </span>
            )}
          </span>
        )}
      </div>
    );
  };

  return (
    <Sheet title="History" onClose={onClose} wide testId="history-panel">
      <div className="bp-history__head">
        <Segmented
          label="View"
          value={tab}
          onChange={setTab}
          testId="history-tab"
          options={[
            { value: "versions", label: "Versions" },
            { value: "family", label: "Family tree" },
          ]}
        />
        {canEdit && (
          <Button size="sm" variant="primary" onClick={() => openPanel(net, { kind: "save" })} data-testid="history-save-as">
            Save as…
          </Button>
        )}
      </div>
      {origin && (
        <p className="bp-origin" data-testid="history-forked-from">
          <Icon.Share size={14} /> {originLine(origin)}
          {origin.worldId && (
            <button type="button" className="linkish" onClick={() => setTab("family")}>
              See the family tree
            </button>
          )}
        </p>
      )}
      <StorageNote ctx={ctx} />
      {tab === "family" ? (
        <FamilyTree lineage={lineage} />
      ) : (
        <>
          <Segmented
            label="Show"
            value={filter}
            onChange={setFilter}
            testId="history-filter"
            options={[
              { value: "all", label: "All" },
              { value: "named", label: "Named" },
              { value: "mine", label: "Mine" },
              { value: "agents", label: "Agents" },
            ]}
          />
          {comparePick && (
            <div className="bp-pick" role="status" data-testid="compare-pick">
              <span>Pick another version to compare with “{comparePick.title}”.</span>
              <Button size="sm" onClick={() => void compare(comparePick, "now")} disabled={comparePick.isHead} data-testid="history-compare-now">
                Compare with now
              </Button>
              <Button size="sm" variant="quiet" onClick={() => setComparePick(null)}>
                Cancel
              </Button>
            </div>
          )}
          {error && (
            <p className="inline-error" role="alert">
              {error}{" "}
              <button type="button" className="linkish" onClick={() => void load()}>
                Try again
              </button>
            </p>
          )}
          {loading && !rows.length && (
            <div className="history" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="history__row">
                  <span className="history__thumb skeleton" />
                  <span className="history__main">
                    <span className="skeleton bp-skel-line" />
                    <span className="skeleton bp-skel-line bp-skel-line--short" />
                  </span>
                </div>
              ))}
            </div>
          )}
          {!loading && groups.length === 0 && !error && <p className="empty">{filter === "named" ? "No named versions yet. Use Save as… to name one." : filter === "agents" ? "No agent changes yet." : filter === "mine" ? "You haven't changed anything here yet." : "Nothing here yet. Every change shows up in History."}</p>}
          <div role="listbox" aria-label="Versions" className="history" data-testid="history-list">
            {groups.map((g) => (
              <div key={g.day} role="group" aria-label={g.day}>
                <h3 className="history__day">{g.day}</h3>
                {g.rows.map((r) => (
                  <div key={r.key}>
                    {rowView(r)}
                    {expanded.has(r.key) && r.folded.slice(1).map((f) => rowView(f, true))}
                  </div>
                ))}
              </div>
            ))}
          </div>
          {nextBefore !== null && (
            <Button size="sm" busy={busy === "older"} onClick={() => void loadOlder()} data-testid="history-load-older">
              Load older versions
            </Button>
          )}
        </>
      )}
      {restoring &&
        createPortal(
        <Dialog title={`Restore “${restoring.title}”?`} onClose={() => setRestoring(null)} testId="restore-confirm">
          <p className="dialog__text">The world goes back to how it looked at version {restoring.revision}, as a new version. Nothing is deleted: everything after it stays in History, and anyone here sees the change.</p>
          <div className="dialog__actions">
            <Button data-autofocus onClick={() => setRestoring(null)}>
              Keep it as it is
            </Button>
            <Button variant="primary" busy={busy === "restore"} onClick={() => void restore(restoring)} data-testid="restore-confirm-yes">
              Restore
            </Button>
          </div>
        </Dialog>,
          // Above the history sheet and a visited scene (both live in the HUD's stacking context).
          document.body,
        )}
    </Sheet>
  );
}

function Thumb({ row, live }: { row: TimelineRow; live: string | null }) {
  const [broken, setBroken] = useState(false);
  if (row.thumbnail && !broken) return <img className="history__thumb bp-thumb" src={row.thumbnail} alt="" loading="lazy" onError={() => setBroken(true)} data-testid="history-thumb" />;
  // The current version has no stored picture yet: show the world as it is now (taken on this device).
  if (live) return <img className="history__thumb bp-thumb bp-thumb--live" src={live} alt="" data-testid="history-thumb-live" />;
  return (
    <span className="history__thumb bp-thumb bp-thumb--none" aria-hidden="true" data-testid="history-thumb-placeholder">
      <span className="mono">v{row.revision}</span>
    </span>
  );
}

function StorageNote({ ctx }: { ctx: WorldCtx }) {
  const st = ctx.config?.provenance.storage;
  if (!st) return null;
  return (
    <p className="bp-provider" data-testid="history-provider">
      <Badge kind={st.cloud ? "cloud" : "local"}>{st.cloud ? "Cloud" : "Local"}</Badge> {st.cloud ? `Versions are kept by ${st.label}.` : "Versions are saved on this server's disk."}
    </p>
  );
}

function FamilyTree({ lineage }: { lineage: LineageResult | null }) {
  if (!lineage) return <p className="empty">The family tree isn't available right now.</p>;
  return (
    <div className="bp-family" data-testid="history-family">
      <LineageTree root={lineage.root} onOpenWorld={(id) => navigate(`/w/${encodeURIComponent(id)}`)} />
    </div>
  );
}
