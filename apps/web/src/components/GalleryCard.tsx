/** Gallery card (spec 7.7) and lineage tree (spec 7.8). */
import { type KeyboardEvent, useRef, useState } from "react";
import type { GalleryCard as GalleryCardData, LineageTreeNode } from "@buildparty/protocol";
import { Button, cx } from "../ui/primitives";
import { Icon } from "../ui/icons";

export function GalleryCard({ card, playingNow = 0, players = "2 to 8 players", unavailable, onPlay, onRemix }: {
  card: GalleryCardData;
  playingNow?: number;
  players?: string;
  unavailable?: boolean;
  onPlay?: () => void;
  onRemix?: () => void;
}) {
  const creator = card.creatorNames[0] ?? "someone";
  const name = `${card.title} by ${creator}. ${playingNow} playing now. ${players}.`;
  return (
    <article className={cx("gcard", unavailable && "gcard--gone")} aria-label={name} data-testid="gallery-card">
      <button type="button" className="gcard__thumb" onClick={onPlay} tabIndex={-1} aria-hidden="true">
        {playingNow > 0 && (
          <span className="live-badge">
            <span className="live-dot" /> {playingNow} playing
          </span>
        )}
      </button>
      <div className="gcard__body">
        <h3 className="gcard__title">{unavailable ? "No longer available" : card.title}</h3>
        <p className="gcard__meta">
          by <a href={`#creator-${encodeURIComponent(creator)}`}>{creator}</a>
          {card.remixedFrom && (
            <>
              {" "}
              · remixed from <a href={`#release-${card.remixedFrom.releaseId}`}>{card.remixedFrom.title}</a>
            </>
          )}
        </p>
        <p className="gcard__meta">
          <Icon.Users size={14} /> {players}
          {card.remixCount > 0 && <> · remixed {card.remixCount} times</>}
        </p>
        {!unavailable && (
          <div className="gcard__actions">
            <Button variant="primary" size="sm" aria-label={`Play ${card.title}`} onClick={onPlay}>
              Play
            </Button>
            {card.remix !== "none" && (
              <Button size="sm" aria-label={`Remix ${card.title}`} onClick={onRemix}>
                Remix
              </Button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

function relationOf(node: LineageTreeNode, currentId: string, depth: number): string {
  if (node.worldId === currentId) return "this world";
  if (depth === 0) return "original";
  return node.kind === "remix" ? "remix" : node.kind === "fork" ? "fork" : "parent";
}

/** Horizontal tree, left (oldest) to right; `role="tree"` with arrow-key navigation. */
export function LineageTree({ root, currentWorldId, onOpen }: { root: LineageTreeNode; currentWorldId: string; onOpen?: (n: LineageTreeNode) => void }) {
  const ref = useRef<HTMLUListElement>(null);
  const [focusId, setFocusId] = useState(currentWorldId);
  const onKey = (e: KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [])];
    const i = items.findIndex((x) => x === document.activeElement);
    if (i < 0) return;
    const next = e.key === "ArrowDown" || e.key === "ArrowRight" ? items[i + 1] : e.key === "ArrowUp" || e.key === "ArrowLeft" ? items[i - 1] : null;
    if (next) {
      e.preventDefault();
      next.focus();
      setFocusId(next.dataset.world ?? "");
    }
  };
  const render = (n: LineageTreeNode, depth: number) => (
    <li key={n.worldId + depth} role="none" className="lt__branch">
      <div
        role="treeitem"
        aria-expanded={n.children.length ? true : undefined}
        aria-label={`${n.title} by ${n.creatorNames[0] ?? "unknown"}, ${relationOf(n, currentWorldId, depth)}`}
        tabIndex={focusId === n.worldId ? 0 : -1}
        data-world={n.worldId}
        className={cx("lt__node", n.worldId === currentWorldId && "is-here", n.kind === "remix" && "is-remix")}
        onClick={() => onOpen?.(n)}
        onKeyDown={(e) => e.key === "Enter" && onOpen?.(n)}
      >
        <span className="lt__thumb" aria-hidden="true" />
        <span className="lt__title">{n.title}</span>
        <span className="lt__who">{n.creatorNames[0]}</span>
        {n.worldId === currentWorldId && <span className="lt__here">You are here</span>}
        {n.kind === "remix" && depth > 0 && <span className="lt__edge">Remix</span>}
      </div>
      {n.children.length > 0 && (
        <ul role="group" className="lt__children">
          {n.children.map((c) => render(c, depth + 1))}
        </ul>
      )}
    </li>
  );
  return (
    <ul ref={ref} role="tree" aria-label="Family tree" className="lt" onKeyDown={onKey} data-testid="lineage-tree">
      {render(root, 0)}
    </ul>
  );
}
