/**
 * Lineage tree (spec 7.8): where a world came from and what grew out of it.
 *
 * - Wide containers: a horizontal tree, oldest on the left; narrow containers (under 560 px, e.g. a
 *   phone or a 440 px panel): a vertical indented list with the same nodes and connectors. The switch
 *   is a container query, so the same component fits a page, a dialog or a side panel.
 * - Fork edges are solid, remix edges dashed and labelled "Remix". The current world has a gold
 *   outline and "You are here". Redacted (private) ancestors are locked "Private world" nodes; the
 *   chain is never broken. Siblings and descendants beyond 3 collapse into "+{n} more" (expands).
 * - `role="tree"` with roving focus: arrows move, Home / End jump, Enter or Space opens a node's
 *   popover (kind, "From version {n}", Open, Play, Remix, Compare) or expands "+{n} more".
 *
 * `LineageView` wraps it with loading and error states around any loader (world or release lineage).
 */
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LineageNodeDto, ReleaseDto } from "@buildparty/protocol";
import { navigate } from "../lib/router";
import { relativeTime } from "../lib/time";
import { Button, cx } from "../ui/primitives";
import { type LineageRow, flattenLineage, kindCopy, pathToCurrent, treeMove } from "./model";
import { RemixDialog } from "./RemixDialog";
import { Cover, LockGlyph, loadBranching } from "./shared";

export interface LineageTreeProps {
  root: LineageNodeDto;
  /** Open a world you can open (default: go to /w/{worldId}). */
  onOpenWorld?: (worldId: string) => void;
  /** Play a release (default: go to /play/{releaseId}). */
  onOpenRelease?: (releaseId: string) => void;
  /** Offer "Compare" with this world for other visible worlds (History panel only). */
  onCompare?: (node: LineageNodeDto) => void;
  /** Accessible name of the tree. */
  label?: string;
}

type NodeRow = Extract<LineageRow, { type: "node" }>;

const defaultOpenWorld = (id: string) => navigate(`/w/${encodeURIComponent(id)}`);
const defaultOpenRelease = (id: string) => navigate(`/play/${encodeURIComponent(id)}`);

export function LineageTree({ root, onOpenWorld = defaultOpenWorld, onOpenRelease = defaultOpenRelease, onCompare, label = "Family tree" }: LineageTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(() => flattenLineage(root, expanded), [root, expanded]);
  const byParent = useMemo(() => {
    const m = new Map<string, LineageRow[]>();
    for (const r of rows) if (r.parentKey !== null) m.set(r.parentKey, [...(m.get(r.parentKey) ?? []), r]);
    return m;
  }, [rows]);
  const here = useMemo(() => pathToCurrent(root).at(-1) ?? "0", [root]);
  const [focusKey, setFocusKey] = useState(here);
  const [open, setOpen] = useState<string | null>(null);
  // `key`: the tree item the Remix dialog was opened from (focus goes back there when it closes).
  const [remix, setRemix] = useState<{ releaseId: string; title: string; creatorName: string; key: string } | null>(null);
  const items = useRef(new Map<string, HTMLLIElement>());
  const wrap = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);

  // Keep the roving tab stop on a row that exists (the tree can change under us).
  const activeKey = rows.some((r) => r.key === focusKey) ? focusKey : here;
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    items.current.get(activeKey)?.focus();
  }, [activeKey, rows]);

  const focusTo = (key: string) => {
    moveFocus.current = true;
    setFocusKey(key);
    // Already the active row: the effect won't re-run, so focus it now (if it is on screen).
    if (key === activeKey) {
      moveFocus.current = false;
      items.current.get(key)?.focus();
    }
  };

  const expand = (parentKey: string) => {
    const before = new Set((rows.find((r) => r.key === parentKey) as NodeRow | undefined)?.childKeys ?? []);
    const next = new Set(expanded).add(parentKey);
    const after = flattenLineage(root, next).find((r) => r.key === parentKey) as NodeRow | undefined;
    setExpanded(next);
    focusTo(after?.childKeys.find((k) => !before.has(k)) ?? parentKey);
  };

  const activate = (row: LineageRow) => {
    if (row.type === "more") expand(row.parentKey);
    else {
      setFocusKey(row.key);
      setOpen((o) => (o === row.key ? null : row.key));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.target instanceof HTMLElement && !e.target.matches('[role="treeitem"]')) return;
    const row = rows.find((r) => r.key === activeKey);
    if (!row) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      activate(row);
      return;
    }
    const to = treeMove(rows, activeKey, e.key);
    if (to === null) return;
    e.preventDefault();
    setOpen(null);
    focusTo(to);
  };

  const closePopover = (refocus: boolean) => {
    const k = open;
    setOpen(null);
    if (refocus && k) items.current.get(k)?.focus();
  };

  const renderRow = (r: LineageRow) => {
    const isStop = r.key === activeKey;
    const ref = (el: HTMLLIElement | null) => {
      if (el) items.current.set(r.key, el);
      else items.current.delete(r.key);
    };
    if (r.type === "more")
      return (
        <li key={r.key} ref={ref} role="treeitem" aria-level={r.depth + 1} aria-label={r.label} tabIndex={isStop ? 0 : -1} className="gal-lt__item gal-lt__item--more" data-key={r.key} data-testid="lineage-more" onFocus={() => setFocusKey(r.key)}>
          <span className="lt__node gal-lt__node gal-lt__more" aria-hidden="true" onClick={() => activate(r)}>
            +{r.count} more
          </span>
        </li>
      );
    const n = r.node;
    const kids = byParent.get(r.key) ?? [];
    return (
      <li
        key={r.key}
        ref={ref}
        role="treeitem"
        aria-level={r.depth + 1}
        aria-label={r.label}
        aria-expanded={kids.length ? true : undefined}
        aria-haspopup="dialog"
        tabIndex={isStop ? 0 : -1}
        className={cx("gal-lt__item", r.depth > 0 && n.kind === "remix" && "is-remix")}
        data-key={r.key}
        data-testid="lineage-node"
        data-redacted={n.redacted ? "true" : "false"}
        data-current={n.current ? "true" : "false"}
        onFocus={(e) => e.target === e.currentTarget && setFocusKey(r.key)}
      >
        {r.depth > 0 && n.kind === "remix" && (
          <span className="gal-lt__edge" aria-hidden="true">
            Remix
          </span>
        )}
        <div
          className={cx("lt__node gal-lt__node", n.current && "is-here", n.redacted && "is-locked", open === r.key && "is-open")}
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            items.current.get(r.key)?.focus();
            activate(r);
          }}
        >
          {n.redacted ? (
            <span className="gal-lt__lock">
              <LockGlyph />
            </span>
          ) : (
            <Cover seed={n.worldId ?? n.releases[0]?.releaseId ?? n.title} title={n.title} className="gal-lt__thumb" />
          )}
          <span className="gal-lt__text">
            <span className="lt__title gal-lt__title">{n.title}</span>
            {n.creatorName && !n.redacted && <span className="lt__who">{n.creatorName}</span>}
            {n.current && <span className="lt__here">You are here</span>}
          </span>
        </div>
        {kids.length > 0 && (
          <ul role="group" className="gal-lt__group">
            {kids.map(renderRow)}
          </ul>
        )}
      </li>
    );
  };

  const rootRow = rows[0] as NodeRow;
  const openRow = open ? (rows.find((r) => r.key === open && r.type === "node") as NodeRow | undefined) : undefined;
  return (
    <div className="gal-lt" ref={wrap} data-testid="lineage-tree">
      <div className="gal-lt__scroll" onScroll={() => open && setOpen(null)}>
        <ul role="tree" aria-label={label} className="gal-lt__tree" onKeyDown={onKeyDown}>
          {renderRow(rootRow)}
        </ul>
      </div>
      {root.children.length === 0 && <p className="gal-lt__note">No forks or remixes yet.</p>}
      {openRow && (
        <NodePopover
          key={openRow.key}
          row={openRow}
          anchor={items.current.get(openRow.key)?.querySelector<HTMLElement>(".gal-lt__node") ?? null}
          container={wrap.current}
          onClose={closePopover}
          onOpenWorld={(id) => {
            setOpen(null);
            onOpenWorld(id);
          }}
          onOpenRelease={(id) => {
            setOpen(null);
            onOpenRelease(id);
          }}
          onCompare={
            onCompare
              ? (node) => {
                  setOpen(null);
                  onCompare(node);
                }
              : undefined
          }
          onRemix={(r) => {
            setOpen(null);
            setRemix({ ...r, key: openRow.key });
          }}
        />
      )}
      {remix && (
        <RemixDialog
          releaseId={remix.releaseId}
          title={remix.title}
          creatorName={remix.creatorName}
          onClose={() => {
            const key = remix.key;
            setRemix(null);
            // The popover that opened it is gone: return focus to its tree item.
            requestAnimationFrame(() => focusTo(key));
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------ popover

function NodePopover({ row, anchor, container, onClose, onOpenWorld, onOpenRelease, onCompare, onRemix }: {
  row: NodeRow;
  anchor: HTMLElement | null;
  container: HTMLElement | null;
  onClose: (refocus: boolean) => void;
  onOpenWorld: (worldId: string) => void;
  onOpenRelease: (releaseId: string) => void;
  onCompare: ((node: LineageNodeDto) => void) | undefined;
  onRemix: (r: { releaseId: string; title: string; creatorName: string }) => void;
}) {
  const n = row.node;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // Remix needs the release's own permission (lineage nodes don't carry it): ask the server.
  const [details, setDetails] = useState<Map<string, ReleaseDto | null>>(() => new Map());

  useLayoutEffect(() => {
    if (!anchor || !container || !ref.current) {
      setPos({ left: 0, top: 0 });
      return;
    }
    const a = anchor.getBoundingClientRect();
    const c = container.getBoundingClientRect();
    const w = ref.current.offsetWidth;
    setPos({ left: Math.max(0, Math.min(a.left - c.left, c.width - w)), top: a.bottom - c.top + 6 });
  }, [anchor, container]);

  // Focus once it is placed and visible (a visibility:hidden element can't take focus).
  const placed = pos !== null;
  useEffect(() => {
    if (!placed || !ref.current) return;
    const first = ref.current.querySelector<HTMLElement>("button");
    (first ?? ref.current).focus();
  }, [placed]);

  useEffect(() => {
    const el = ref.current;
    const away = (e: PointerEvent) => {
      if (el && !el.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose(false);
    };
    // Native (not React) so Escape stops here before an enclosing Dialog's own native listener closes it.
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose(true);
    };
    document.addEventListener("pointerdown", away);
    el?.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      el?.removeEventListener("keydown", esc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Newer servers say per release whether it can be remixed (`releases[].remixAllowed`); older ones
  // need each release's details.
  const ext = n.releases as ReadonlyArray<LineageRelease>;
  const known = ext.length > 0 && ext.every((r) => typeof r.remixAllowed === "boolean");
  useEffect(() => {
    let live = true;
    const ids = known ? [] : n.releases.slice(0, 4).map((r) => r.releaseId);
    if (!ids.length) return;
    void loadBranching().then(({ branchingApi }) =>
      Promise.all(ids.map((id) => branchingApi.release(id).then((r) => [id, r] as const, () => [id, null] as const))).then((pairs) => live && setDetails(new Map(pairs))),
    );
    return () => {
      live = false;
    };
  }, [n, known]);

  const many = n.releases.length > 1;
  const createdAt = (n as { createdAt?: string | null }).createdAt;
  const made = createdAt ? Date.parse(createdAt) : NaN;
  return (
    <div
      ref={ref}
      className="popover gal-lt-pop"
      role="dialog"
      aria-label={n.redacted ? "Private world" : n.title}
      tabIndex={-1}
      style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }}
      data-testid="lineage-popover"
    >
      <p className="gal-lt-pop__kind">
        {kindCopy(n.kind)}
        {n.current ? " · this world" : ""}
      </p>
      <p className="gal-lt-pop__title">{n.title}</p>
      {n.creatorName && !n.redacted && <p className="gal-lt-pop__line">by {n.creatorName}</p>}
      {n.from && <p className="gal-lt-pop__line">From version {n.from.revision}</p>}
      {Number.isFinite(made) && <p className="gal-lt-pop__line">Made {relativeTime(made)}</p>}
      {n.redacted && <p className="gal-lt-pop__line">This world is private, so you can't open it.</p>}
      <div className="gal-lt-pop__actions">
        {n.worldId && (
          <Button size="sm" onClick={() => onOpenWorld(n.worldId!)} data-testid="lineage-open">
            Open
          </Button>
        )}
        {onCompare && n.worldId && !n.current && (
          <Button size="sm" onClick={() => onCompare(n)}>
            Compare
          </Button>
        )}
        {ext.map((r) => {
          const d = details.get(r.releaseId);
          const name = many ? `${r.title} (version ${r.revision})` : r.title;
          const remixable = typeof r.remixAllowed === "boolean" ? r.remixAllowed : !!d?.remixAllowed && !d.unpublishedAt;
          return (
            <span key={r.releaseId} className="gal-lt-pop__release">
              <Button size="sm" variant="secondary" aria-label={`Play ${name}`} onClick={() => onOpenRelease(r.releaseId)} data-testid="lineage-play">
                {many ? `Play version ${r.revision}` : "Play"}
              </Button>
              {remixable && (
                <Button size="sm" aria-label={`Remix ${name}`} onClick={() => onRemix({ releaseId: r.releaseId, title: d?.title ?? r.title, creatorName: d?.creatorName ?? n.creatorName ?? "The creator" })} data-testid="lineage-remix">
                  Remix
                </Button>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** A lineage release; `remixAllowed` is additive (absent from older servers). */
type LineageRelease = LineageNodeDto["releases"][number] & { remixAllowed?: boolean };

// ------------------------------------------------------------------------------------ loader

export interface LineageViewProps extends Omit<LineageTreeProps, "root"> {
  /** e.g. `() => branchingApi.worldLineage(worldId)` or `() => branchingApi.releaseLineage(releaseId)`. */
  load: () => Promise<{ root: LineageNodeDto }>;
}

type ViewState = { kind: "loading" } | { kind: "error"; line: string } | { kind: "ready"; root: LineageNodeDto };

export function LineageView({ load, ...tree }: LineageViewProps) {
  const [s, setS] = useState<ViewState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let live = true;
    setS({ kind: "loading" });
    loadRef.current().then(
      (r) => live && setS({ kind: "ready", root: r.root }),
      async (e) => {
        const { BranchingError, branchingErrorCopy } = await loadBranching();
        const specific = e instanceof BranchingError && (e.offline || e.status === 401 || e.status === 404 || e.status === 429);
        if (live) setS({ kind: "error", line: specific ? branchingErrorCopy(e) : "Try again in a moment." });
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  if (s.kind === "loading")
    return (
      <div className="gal-lt gal-lt--loading" aria-busy="true" data-testid="lineage-loading">
        <span className="gal-sr">Loading the family tree…</span>
        {[0, 1, 2].map((i) => (
          <span key={i} className="skeleton gal-skeleton gal-skeleton--node" aria-hidden="true" />
        ))}
      </div>
    );
  if (s.kind === "error")
    return (
      <div className="empty" role="alert" data-testid="lineage-error">
        <p>We couldn't load the family tree. {s.line}</p>
        <Button onClick={retry}>Try again</Button>
      </div>
    );
  return <LineageTree root={s.root} {...tree} />;
}

export default LineageView;
