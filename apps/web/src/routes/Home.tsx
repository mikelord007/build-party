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

export function Home() {
  const person = useStore(personStore);
  const online = useOnline();
  const [text, setText] = useState("");
  const [pendingExample, setPendingExample] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const recent = useMemo(() => loadRecent(), []);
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

  const create = async () => {
    if (!canCreate) return;
    setCreating(true);
    setCreateError(null);
    try {
      const prompt = text.trim();
      const title = prompt.split(/[.:,]/)[0]!.slice(0, 80).trim() || "New world";
      const { api, apiIsLocal } = await loadApi();
      const created = await api.createWorld({ title, description: prompt.slice(0, 500) });
      // No world service yet: generation is not available offline. Be honest and keep the prompt.
      if (apiIsLocal) {
        setCreating(false);
        setCreateError("Creating from a prompt needs the Build Party server, which isn't connected here. Your prompt is still here. Start Empty opens the local sandbox.");
        return;
      }
      navigate(`/w/${created.worldId}`);
    } catch (e) {
      setCreating(false);
      const { errorCopy } = await loadErrors();
      setCreateError(`We couldn't start that world. Your prompt is still here. ${errorCopy(e)}`);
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
              <Button className="btn--outlined" disabled={!online} onClick={() => navigate("/sandbox?empty=1")} data-testid="start-empty">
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
              {recent.slice(0, 4).map((w) => (
                <li key={w.id}>
                  <Link className="tile" href={w.id === "wld_sandbox" ? "/sandbox" : `/w/${w.id}`} aria-label={`${w.title}, edited ${relativeTime(w.editedAt)}, 0 people here now`}>
                    <span className="tile__thumb" aria-hidden="true" />
                    <span className="tile__title">{w.title}</span>
                    <span className="tile__meta">Edited {relativeTime(w.editedAt)}</span>
                    <span className="tile__meta">{w.people.length ? w.people.slice(0, 2).join(", ") + (w.people.length > 2 ? ` +${w.people.length - 2}` : "") : "Just you"}</span>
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
              <p>{import.meta.env.VITE_BP_API ? "Nothing published yet. Be the first." : "Public games show up here once the Build Party server is connected."}</p>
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
