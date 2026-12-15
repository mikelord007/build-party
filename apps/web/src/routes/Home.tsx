/** Home (spec 1): logo, "What do you want to play?", prompt card, editable examples, recent worlds, discover. */
import { type KeyboardEvent, Suspense, lazy, useEffect, useRef, useState } from "react";
import { Link, navigate } from "../lib/router";
import { Button } from "../ui/primitives";
import { Icon } from "../ui/icons";
import { personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { effectiveReducedMotion, settingsStore } from "../lib/settings";
import { useTypewriterWords } from "./useTypewriterWords";
import { Discover } from "../gallery/Discover";
import { MyWorlds } from "../gallery/MyWorlds";
import { emptyWorldTitle } from "../gallery/model";
import { CreateProgress } from "../gallery/CreateProgress";
import { HomeSky } from "./HomeSky";
import { HomeAbout } from "./HomeAbout";
import { type Idea, type IdeaIcon, pickIdeas } from "./ideas";
import type { WorldCreateStep } from "@buildparty/protocol";
import { markSeeding } from "../agent/seeding";

const HomeLook = lazy(() => import("./HomeLook"));

/** Headline words, typed in turn; "play" first so the page reads right before any animation. */
const HEADLINE_WORDS = ["play?", "build?", "explore?", "imagine?", "race?"] as const;

// Review P2-10: each icon matches its idea (by setting, else by game mode; see ideas.ts).
const IDEA_ICONS: Record<IdeaIcon, (typeof Icon)[keyof typeof Icon]> = {
  block: Icon.Block,
  snowflake: Icon.Snowflake,
  anchor: Icon.Anchor,
  flag: Icon.Flag,
  magnet: Icon.Magnet,
  users: Icon.Users,
  hill: Icon.Hill,
  spark: Icon.Spark,
  up: Icon.Up,
  tree: Icon.Tree,
  play: Icon.Play,
  find: Icon.Find,
};

/** Developer-only link to the local sandbox (review P1-22): dev builds or `?dev=1`. */
function showDevLink(): boolean {
  if (import.meta.env.DEV) return true;
  try {
    return new URLSearchParams(location.search).get("dev") === "1";
  } catch {
    return false;
  }
}

function readPicked(): boolean {
  try {
    return localStorage.getItem("bp.profile.picked") === "1";
  } catch {
    return false;
  }
}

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

export function Home() {
  const person = useStore(personStore);
  const online = useOnline();
  const reducedMotion = effectiveReducedMotion(useStore(settingsStore));
  const headWord = useTypewriterWords(HEADLINE_WORDS, { reduced: reducedMotion });
  const [text, setText] = useState("");
  // A random four ideas per visit, stable for the page's lifetime; Shuffle picks four new ones.
  const [ideas, setIdeas] = useState<Idea[]>(() => pickIdeas(4));
  // Every idea shown on this page, so a filled-in idea from before a shuffle still counts as one.
  const shown = useRef<Set<string>>(new Set(ideas.map((i) => i.text)));
  const [pendingExample, setPendingExample] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // The server's creation steps (live over SSE, or from the JSON answer when it didn't stream).
  const [steps, setSteps] = useState<WorldCreateStep[]>([]);
  const [created, setCreated] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const [picked, setPicked] = useState(readPicked);
  const [lookOpen, setLookOpen] = useState(false);
  const signedIn = picked && !!person.name && person.name !== "Guest";
  // "Sign in" makes this browser's guest profile (the same one joining a world makes), then the look editor.
  const signIn = async () => {
    try {
      const [{ api }, { ensurePerson }] = await Promise.all([loadApi(), loadIdentity()]);
      await ensurePerson(api);
      setLookOpen(true);
    } catch (e) {
      const { errorCopy } = await loadErrors();
      setCreateError(`We couldn't sign you in. ${errorCopy(e)}`);
    }
  };

  useEffect(() => {
    // Old bookmarks and links shared before the footer pages moved.
    const followBookmark = () => {
      const page = /^#(privacy|safety)(?:-title)?$/.exec(location.hash)?.[1];
      if (page) navigate(`/${page}${location.search}${location.hash}`, { replace: true });
      return !!page;
    };
    window.addEventListener("hashchange", followBookmark);
    if (!followBookmark() && window.matchMedia?.("(min-width: 1024px) and (pointer: fine)").matches) field.current?.focus();
    return () => window.removeEventListener("hashchange", followBookmark);
  }, []);

  const activeExample = ideas.findIndex((e) => e.text === text);
  const canCreate = text.trim().length >= 3 && online && !creating;

  const useExample = (idea: string) => {
    const isOwn = text.trim().length > 0 && !shown.current.has(text);
    if (isOwn) {
      setPendingExample(idea);
      return;
    }
    fill(idea);
  };
  const fill = (idea: string) => {
    setText(idea);
    setPendingExample(null);
    requestAnimationFrame(() => {
      const f = field.current;
      if (!f) return;
      f.focus();
      f.setSelectionRange(f.value.length, f.value.length);
    });
  };

  const shuffle = () => {
    const next = pickIdeas(4, undefined, new Set(ideas.map((i) => i.text)));
    for (const i of next) shown.current.add(i.text);
    setIdeas(next);
  };

  const create = async (empty = false) => {
    if (empty ? !online || creating : !canCreate) return;
    setCreating(true);
    setCreateError(null);
    setSteps([]);
    setCreated(false);
    try {
      const prompt = text.trim();
      const [{ api }, { ensurePerson, markProfilePicked }, { upsertStep }] = await Promise.all([loadApi(), loadIdentity(), loadErrors()]);
      const { person } = await ensurePerson(api);
      const title = empty ? emptyWorldTitle(person.name) : prompt.split(/[.:,]/)[0]!.slice(0, 80).trim() || "New world";
      let seen: WorldCreateStep[] = [];
      const result = await api.createWorld(empty ? { title, startEmpty: true } : { title, description: prompt.slice(0, 500), prompt: prompt.slice(0, 2000) }, {
        onStep: (st) => {
          seen = upsertStep(seen, st);
          setSteps((list) => upsertStep(list, st));
        },
      });
      // The agents plan the world after it opens: let the world say so while they do.
      if (!empty) markSeeding(result.worldId, result.steps?.length ? result.steps : seen);
      // Creating a world counts as having picked a profile (identity.ts): someone who already has a
      // name goes straight into their new world instead of through the "Welcome to" join card (live:
      // a fresh guest session created the world, then had to submit the card before entering).
      if (person.name && person.name !== "Guest") markProfilePicked();
      // Not streamed: show the steps the server reported with its answer (no replayed animation).
      if (!result.streamed && result.steps?.length) setSteps(result.steps);
      setCreated(true);
      // A beat to see the finished list, then into the world.
      await new Promise((r) => setTimeout(r, result.steps?.length ? 450 : 0));
      navigate(`/w/${result.worldId}`);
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
      <div className="skip-links" data-testid="home-skip-links">
        <a
          href="#home-prompt"
          className="skip-link"
          onClick={(e) => {
            e.preventDefault();
            field.current?.focus();
          }}
          data-testid="skip-to-prompt"
        >
          Skip to prompt
        </a>
        <a href="#discover" className="skip-link" data-testid="skip-to-discover">
          Skip to Discover
        </a>
      </div>
      <HomeSky />
      <header className="home__header">
        <Link href="/" aria-label="Build Party home" className="home__logo">
          <img src="/brand/logo-dark.svg" alt="" />
        </Link>
        <nav className="home__nav" aria-label="Main">
          <a href="#discover">Discover</a>
          <a href="#recent">Your worlds</a>
          {/* Review P1-23: a guest with a profile gets a real button to their look; signed out, a quiet "Sign in". */}
          {signedIn ? (
            <button
              type="button"
              className="account"
              style={{ background: `var(--player-${person.look.colourSlot})`, color: `var(--player-${person.look.colourSlot}-on)` }}
              aria-label={`Your look, ${person.name}`}
              title={`Your look, ${person.name}`}
              onClick={() => setLookOpen(true)}
              data-testid="account-button"
            >
              {person.name.slice(0, 1).toUpperCase()}
            </button>
          ) : (
            <Button variant="quiet" size="sm" onClick={() => void signIn()} data-testid="sign-in">
              <Icon.Users size={17} /> Sign in
            </Button>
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
            {/* Screen readers get one stable sentence; the typed word is decorative. */}
            <span className="sr-only">What do you want to play?</span>
            <span aria-hidden="true">
              What do you want to{" "}
              <span className="typewriter">
                {headWord && <span className="typewriter__word">{headWord}</span>}
                {!reducedMotion && <span className="typewriter__caret" />}
              </span>
            </span>
          </h1>
          <div className="prompt-card">
            <textarea
              ref={field}
              id="home-prompt"
              className="prompt-card__field"
              aria-label="Describe your world"
              placeholder="Describe a game or a place. A castle siege, a snowy race, a quiet fishing island…"
              rows={3}
              value={text}
              readOnly={creating}
              onChange={(e) => {
                setText(e.target.value);
                setCreateError(null);
                if (!creating) setSteps([]);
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
              <span className="prompt-card__helper"><Icon.Users size={18} /> Your friends can join while it builds.</span>
              <Button className="btn--outlined" disabled={!online || creating} onClick={() => void create(true)} data-testid="start-empty">
                Start Empty
              </Button>
              <Button variant="primary" size="lg" className="glow" disabled={!canCreate} busy={creating} onClick={() => void create()} data-testid="create-world">
                {!creating && (
                  <svg aria-hidden="true" width="19" height="19" viewBox="0 0 20 20" fill="currentColor">
                    <path d="m8 3 2.4 5.6L16 11l-5.6 2.4L8 19l-2.4-5.6L0 11l5.6-2.4ZM16 0l1.2 2.8L20 4l-2.8 1.2L16 8l-1.2-2.8L12 4l2.8-1.2Z" />
                  </svg>
                )}
                {creating ? "Creating…" : "Create World"}
              </Button>
            </div>
            {(creating || steps.length > 0) && <CreateProgress active={creating} steps={steps} finished={created} failed={!creating && !!createError} />}
            {createError && (
              <p className="inline-error" role="alert">
                <Icon.X size={16} /> {createError}
              </p>
            )}
          </div>
          <div className="examples">
            <div className="examples__head">
              <span><strong>Or start from an idea.</strong> Tap one to edit it.</span>
              <button type="button" className="examples__shuffle" aria-label="Show other ideas" title="Show other ideas" onClick={shuffle} data-testid="ideas-shuffle">
                <Icon.Rotate size={14} />
                Shuffle
              </button>
            </div>
            <ul aria-live="polite">
              {ideas.map((ex, i) => {
                const I = IDEA_ICONS[ex.icon];
                const on = activeExample === i;
                return (
                  <li key={ex.text}>
                    <button type="button" className="example" aria-pressed={on} onClick={() => useExample(ex.text)} data-testid="home-idea" data-mode={ex.mode}>
                      <span className="example__icon"><I size={21} /></span>
                      <span className="example__text" title={ex.text}>{ex.text}</span>
                      <span className="sr-only">{on ? "In the box" : "Use this"}</span>
                      {on ? <Icon.Check size={17} /> : <Icon.Up className="example__arrow" size={16} />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
          {showDevLink() && (
            <p className="home__dev">
              <Link href="/sandbox">Open the local sandbox</Link> <span className="badge badge--local">Local</span> single player, no server, for development.
            </p>
          )}
        </section>

        <MyWorlds />

        <Discover />

        <HomeAbout />
      </main>
      {lookOpen && (
        <Suspense fallback={null}>
          <HomeLook onClose={() => setLookOpen(false)} onSaved={() => setPicked(true)} />
        </Suspense>
      )}
      <footer className="home__footer">
        <img src="/brand/symbol.svg" alt="" aria-hidden="true" width={24} height={24} />
        <span>Build Party</span>
        <a href="#how">How it works</a>
        <Link href="/safety">Safety</Link>
        <Link href="/privacy">Privacy</Link>
      </footer>
    </div>
  );
}
