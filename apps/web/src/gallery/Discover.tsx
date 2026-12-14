/**
 * Home "Discover public games" (spec 1.1 item 4, 1.3, 7.7): public releases from GET /api/gallery
 * (works signed out: browsing never creates a guest session; Remix makes one first, like invites),
 * skeletons while loading, error and empty states, and "Load more" with the server's cursor.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Button } from "../ui/primitives";
import { GALLERY_INITIAL, type GalleryCardView, galleryReducer } from "./model";
import { ReleaseCard } from "./ReleaseCard";
import { RemixDialog } from "./RemixDialog";
import { loadApiClient, loadBranching, loadIdentity } from "./shared";

const PAGE = 12;

export function Discover() {
  const [s, dispatch] = useReducer(galleryReducer, GALLERY_INITIAL);
  const [remix, setRemix] = useState<GalleryCardView | null>(null);
  const live = useRef(true);
  const firstNew = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const fetchPage = useCallback(async (cursor: string | null) => {
    const { branchingApi } = await loadBranching();
    return branchingApi.gallery(cursor, PAGE);
  }, []);

  // Remixing makes a world, so it needs a session (a guest one if signed out); browsing does not.
  const openRemix = useCallback(async (card: GalleryCardView) => {
    try {
      const [{ api }, { ensurePerson }] = await Promise.all([loadApiClient(), loadIdentity()]);
      await ensurePerson(api);
    } catch {
      /* the dialog reports a failed remix itself */
    }
    if (live.current) setRemix(card);
  }, []);

  const load = useCallback(() => {
    dispatch({ type: "load" });
    fetchPage(null).then(
      (p) => live.current && dispatch({ type: "page", cards: p.cards, nextCursor: p.nextCursor, append: false }),
      () => live.current && dispatch({ type: "fail", append: false }),
    );
  }, [fetchPage]);

  useEffect(() => {
    live.current = true;
    load();
    return () => {
      live.current = false;
    };
  }, [load]);

  const loadMore = () => {
    if (!s.nextCursor || s.more) return;
    dispatch({ type: "loadMore" });
    fetchPage(s.nextCursor).then(
      (p) => {
        if (!live.current) return;
        firstNew.current = p.cards.find((c) => !s.cards.some((x) => x.releaseId === c.releaseId))?.releaseId ?? null;
        dispatch({ type: "page", cards: p.cards, nextCursor: p.nextCursor, append: true });
      },
      () => live.current && dispatch({ type: "fail", append: true }),
    );
  };

  // After "Load more", move focus to the first new card's Play button (the button that had focus is gone).
  useEffect(() => {
    const id = firstNew.current;
    if (!id) return;
    firstNew.current = null;
    listRef.current?.querySelector<HTMLElement>(`[data-release-id="${CSS.escape(id)}"] [data-testid="gallery-play"]`)?.focus();
  }, [s.cards]);

  return (
    <section id="discover" className="home__section" aria-labelledby="discover-title" aria-busy={s.status === "loading" || s.more || undefined} data-testid="discover">
      <div className="section-head">
        <h2 id="discover-title">Discover public games</h2>
      </div>
      {s.status === "loading" && (
        <ul className="cards gal-cards" aria-label="Loading public games">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="skeleton gal-skeleton gal-skeleton--card" aria-hidden="true" />
          ))}
        </ul>
      )}
      {s.status === "error" && (
        <div className="empty" role="alert">
          <p>We couldn't load public games.</p>
          <Button onClick={load}>Try again</Button>
        </div>
      )}
      {s.status === "ready" && s.cards.length === 0 && (
        <div className="empty">
          <p>Nothing published yet. Public games will show up here.</p>
        </div>
      )}
      {s.status === "ready" && s.cards.length > 0 && (
        <>
          <ul className="cards gal-cards" ref={listRef}>
            {s.cards.map((c) => (
              <li key={c.releaseId}>
                <ReleaseCard card={c} onRemix={(card) => void openRemix(card)} />
              </li>
            ))}
          </ul>
          {(s.nextCursor || s.moreError) && (
            <div className="gal-more">
              {s.moreError && (
                <p className="gal-more__error" role="alert">
                  We couldn't load more games. Try again.
                </p>
              )}
              {s.nextCursor && (
                <Button busy={s.more} disabled={s.more} onClick={loadMore} data-testid="gallery-more">
                  {s.more ? "Loading…" : "Load more"}
                </Button>
              )}
            </div>
          )}
        </>
      )}
      {remix && <RemixDialog releaseId={remix.releaseId} title={remix.title} creatorName={remix.creatorName} onClose={() => setRemix(null)} />}
    </section>
  );
}

export default Discover;
