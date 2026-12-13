/** Home (spec 1): logo, "What do you want to play?", prompt card, editable examples, recent worlds, discover. */
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { GalleryCard as GalleryCardData } from "@buildparty/protocol";
import { Link, navigate } from "../lib/router";
import { Button } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { loadRecent, relativeTime } from "../lib/time";
import { personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { GalleryCard } from "../components/GalleryCard";

export const EXAMPLES = [
  "Make a low-poly medieval island with a castle on the hill, a village, a forest and a lake at sunset.",
  "A snowy mountain race: sled down from the peak, first to the frozen lake wins.",
  "Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests.",
  "Pirate cove with two ships, a rope bridge and a capture-the-flag round.",
] as const;

const EXAMPLE_ICONS = [Icon.Block, Icon.Spark, Icon.Flag, Icon.Tree];

function useOnline(): boolean {
  const [on, setOn] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setOn(true);
    const down = () => setOn(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return on;
}

/** The API client (and the protocol schemas it validates with) loads after first paint. */
const loadApi = () => import("../lib/apiClient");
const loadErrors = () => import("../lib/api");
const loadIdentity = () => import("../net/identity");

interface RecentTile {
  id: string;
  title: string;
  editedAt: number;
  meta: string;
  href: string;
}

export function Home() {
  const person = useStore(personStore);
  const online = useOnline();
  const [text, setText] = useState("");
  const [pendingExample, setPendingExample] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const localRecent = useMemo(() => loadRecent(), []);
  const [serverRecent, setServerRecent] = useState<RecentTile[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadApi()
      .then(async ({ api }) => ((await api.session()) ? api.listWorlds() : []))
      .then(
        (list) => live && setServerRecent(list.map((w) => ({ id: w.worldId, title: w.title, editedAt: Date.parse(w.lastOpenedAt ?? w.updatedAt), meta: w.role === "owner" ? "Yours" : `By ${w.ownerName}`, href: `/w/${w.worldId}` }))),
        () => live && setServerRecent([]),
      );
    return () => {
      live = false;
    };
  }, []);
  const recent: RecentTile[] = [
    ...(serverRecent ?? []),
    ...localRecent.filter((w) => w.id === "wld_sandbox").map((w) => ({ id: w.id, title: `${w.title} (local)`, editedAt: w.editedAt, meta: "Local sandbox", href: "/sandbox" })),
  ].sort((a, b) => b.editedAt - a.editedAt);
  const [gallery, setGallery] = useState<{ state: "loading" } | { state: "ok"; cards: GalleryCardData[] } | { state: "error" }>({ state: "loading" });

  const loadGallery = () => {
    setGallery({ state: "loading" });
    void loadApi()
      .then(({ api }) => api.gallery())
      .then(
      (cards) => setGallery({ state: "ok", cards }),
      () => setGallery({ state: "error" }),
    );
  };
  useEffect(loadGallery, []);

  useEffect(() => {
    if (window.matchMedia?.("(min-width: 1024px) and (pointer: fine)").matches) field.current?.focus();
  }, []);

  const activeExample = EXAMPLES.findIndex((e) => e === text);
  const canCreate = text.trim().length >= 3 && online && !creating;

  const useExample = (i: number) => {
    const isOwn = text.trim().length > 0 && !EXAMPLES.includes(text as (typeof EXAMPLES)[number]);
    if (isOwn) {
      setPendingExample(i);
      return;
    }
    fill(i);
  };
  const fill = (i: number) => {
    setText(EXAMPLES[i]!);
    setPendingExample(null);
    requestAnimationFrame(() => {
      const f = field.current;
      if (!f) return;
      f.focus();
      f.setSelectionRange(f.value.length, f.value.length);
    });
  };

  const create = async (empty = false) => {
    if (empty ? !online || creating : !canCreate) return;
    setCreating(true);
    setCreateError(null);
    try {
      const prompt = text.trim();
      const title = empty ? "Empty island" : prompt.split(/[.:,]/)[0]!.slice(0, 80).trim() || "New world";
      const [{ api }, { ensurePerson }] = await Promise.all([loadApi(), loadIdentity()]);
      await ensurePerson(api);
      const created = await api.createWorld(empty ? { title, startEmpty: true } : { title, description: prompt.slice(0, 500), prompt: prompt.slice(0, 2000) });
      navigate(`/w/${created.worldId}`);
    } catch (e) {
      setCreating(false);
      const { errorCopy } = await loadErrors();
      setCreateError(empty ? `We couldn't start an empty world. ${errorCopy(e)}` : `We couldn't start that world. Your prompt is still here. ${errorCopy(e)}`);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void create();
    }
  };

  return (
    <div className="home">
      <div className="home__backdrop" aria-hidden="true" />
      <header className="home__header">
        <Link href="/" aria-label="Build Party home" className="home__logo">
          <img src="/brand/logo-dark.svg" alt="" />
        </Link>
        <nav className="home__nav" aria-label="Main">
          <a href="#discover">Discover</a>
          <a href="#recent">Your worlds</a>
          {person.name ? (
            <span className="account" style={{ background: `var(--player-${person.look.colourSlot})`, color: `var(--player-${person.look.colourSlot}-on)` }} aria-label={`Signed in on this device as ${person.name}`} role="img">
              {person.name.slice(0, 1).toUpperCase()}
            </span>
          ) : (
            <Button size="sm">Sign in</Button>
          )}
        </nav>
      </header>
      {!online && (
        <div className="banner" role="status">
          You're offline. You can read, but you can't create or join until you're back.
        </div>
      )}
      <main className="home__main">
        <section className="hero" aria-labelledby="hero-title">
          <h1 id="hero-title" className="hero__title">
            What do you want to play?
          </h1>
          <div className="prompt-card">
            <textarea
              ref={field}
              className="prompt-card__field"
              aria-label="Describe your world"
              placeholder="Describe a game or a place. A castle siege, a snowy race, a quiet fishing island…"
              rows={3}
              value={text}
              readOnly={creating}
              onChange={(e) => {
                setText(e.target.value);
                setCreateError(null);
              }}
              onKeyDown={onKey}
              data-testid="home-prompt"
            />
            {pendingExample !== null && (
              <div className="inline-ask" role="group" aria-label="Replace what you wrote?">
                <span>Replace what you wrote?</span>
                <Button size="sm" onClick={() => fill(pendingExample)}>
                  Replace
                </Button>
                <Button size="sm" onClick={() => setPendingExample(null)}>
                  Keep mine
                </Button>
              </div>
            )}
            <div className="prompt-card__actions">
              <span className="prompt-card__helper">Your friends can join while it builds.</span>
              <Button className="btn--outlined" disabled={!online || creating} onClick={() => void create(true)} data-testid="start-empty">
                Start Empty
              </Button>
              <Button variant="primary" size="lg" className="glow" disabled={!canCreate} busy={creating} onClick={() => void create()} data-testid="create-world">
                {creating ? "Creating…" : "Create World"}
              </Button>
            </div>
            {createError && (
              <p className="inline-error" role="alert">
                <Icon.X size={16} /> {createError}
              </p>
            )}
          </div>
          <div className="examples">
            <span className="caps-pill">Or start from an idea. Tap one to edit it.</span>
            <ul>
              {EXAMPLES.map((ex, i) => {
                const I = EXAMPLE_ICONS[i]!;
                const on = activeExample === i;
                return (
                  <li key={ex}>
                    <button type="button" className="example" aria-pressed={on} onClick={() => useExample(i)}>
                      <I size={20} />
                      <span className="example__text">{ex}</span>
                      <span className="example__hint">{on ? "In the box" : "Use this"}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="home__dev">
            <Link href="/sandbox">Open the local sandbox</Link> <span className="badge badge--local">Local</span> single player, no server, for development.
          </p>
        </section>

        {recent.length > 0 && (
          <section id="recent" className="home__section" aria-labelledby="recent-title">
            <div className="section-head">
              <h2 id="recent-title">Jump back in</h2>
              <a href="#recent">All your worlds</a>
            </div>
            <ul className="tiles">
              {recent.slice(0, 8).map((w) => (
                <li key={w.id}>
                  <Link className="tile" href={w.href} aria-label={`${w.title}, opened ${relativeTime(w.editedAt)}`} data-testid="recent-world">
                    <span className="tile__thumb" aria-hidden="true" />
                    <span className="tile__title">{w.title}</span>
                    <span className="tile__meta">Opened {relativeTime(w.editedAt)}</span>
                    <span className="tile__meta">{w.meta}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section id="discover" className="home__section" aria-labelledby="discover-title">
          <div className="section-head">
            <h2 id="discover-title">Discover public games</h2>
            <a href="#discover">See all</a>
          </div>
          {gallery.state === "loading" && (
            <ul className="cards">
              {[0, 1, 2, 3].map((i) => (
                <li key={i} className="skeleton" aria-hidden="true" />
              ))}
            </ul>
          )}
          {gallery.state === "error" && (
            <div className="empty">
              <p>We couldn't load public games.</p>
              <Button onClick={loadGallery}>Try again</Button>
            </div>
          )}
          {gallery.state === "ok" && gallery.cards.length === 0 && (
            <div className="empty">
              <p>Nothing published yet. Public games will show up here.</p>
            </div>
          )}
          {gallery.state === "ok" && gallery.cards.length > 0 && (
            <ul className="cards">
              {gallery.cards.map((c) => (
                <li key={c.releaseId}>
                  <GalleryCard card={c} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
      <footer className="home__footer">
        <img src="/brand/symbol-mono.svg" alt="" aria-hidden="true" width={24} height={24} />
        <span>Build Party</span> · <a href="#how">How it works</a> · <a href="#safety">Safety</a> · <a href="#privacy">Privacy</a>
      </footer>
    </div>
  );
}
