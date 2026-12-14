/**
 * /play/:releaseId: the play page for anyone with the link (spec 7.7 "Play").
 *
 * ensurePerson (guest session) -> GET /api/releases/:id -> a card with Play / Remix / Family tree.
 * Play: the name / look picker once (JoinCard, role Player), then the world in play mode through the
 * release room (releaseApiClient swaps the room ticket for POST /api/releases/:id/room-ticket).
 * 404 and unpublished releases get their own plain states.
 */
import { type ReactNode, Suspense, lazy, useEffect, useState } from "react";
import type { ReleaseDto } from "@buildparty/protocol";
import { api } from "../lib/apiClient";
import type { PublicConfig } from "../lib/api";
import { errorCopy } from "../lib/api";
import { Link, navigate } from "../lib/router";
import { personStore } from "../lib/identity";
import { useStore } from "../lib/store";
import { Button, Dialog, toast } from "../ui/primitives";
import { ensurePerson, hasPickedProfile, markProfilePicked, saveProfile } from "../net/identity";
import type { NetSession } from "../net/session";
import { BranchingError, branchingApi, branchingErrorCopy, releaseApiClient } from "../branching/api";
import { JoinCard } from "../routes/JoinCard";
import { LineageView } from "./LineageTree";
import { RemixDialog } from "./RemixDialog";
import { playedCopy, remixedCopy, remixedFromPrivate } from "./model";
import { Cover } from "./shared";
import { playHref } from "./ReleaseCard";

const WorldScreen = lazy(() => import("../world/WorldScreen"));

type State =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error"; line: string }
  | { kind: "card"; release: ReleaseDto }
  | { kind: "pick"; release: ReleaseDto }
  | { kind: "enter"; release: ReleaseDto };

/**
 * Stopgap until the asset loader takes a base URL: strangers can't read the world's draft asset route
 * (/api/assets/:worldId/:branchId/:kind/:hash), so point the session's loader at the release gateway
 * (/api/assets/releases/:releaseId/:kind/:hash). Replaces AssetLoader's private fetchImpl at runtime.
 */
export function pointAssetsAtRelease(session: NetSession, releaseId: string): void {
  const prefix = `/api/assets/releases/${encodeURIComponent(releaseId)}/`;
  (session.assets as unknown as { fetchImpl: typeof fetch }).fetchImpl = (input, init) => fetch(String(input).replace(/^\/api\/assets\/[^/]+\/[^/]+\//, prefix), init);
}

export default function PlayRoute({ releaseId }: { releaseId: string }) {
  const person = useStore(personStore);
  const [state, setState] = useState<State>({ kind: "loading" });
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [remixOpen, setRemixOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);

  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    setRemixOpen(false);
    setTreeOpen(false);
    (async () => {
      try {
        await ensurePerson(api);
        const [release, cfg] = await Promise.all([branchingApi.release(releaseId), api.publicConfig().catch(() => null)]);
        if (!live) return;
        setConfig(cfg);
        setState({ kind: "card", release });
      } catch (e) {
        if (!live) return;
        if (e instanceof BranchingError && e.status === 404) setState({ kind: "missing" });
        else setState({ kind: "error", line: e instanceof BranchingError ? branchingErrorCopy(e) : errorCopy(e) });
      }
    })();
    return () => {
      live = false;
    };
  }, [releaseId, attempt]);

  useEffect(() => {
    if (state.kind === "card" || state.kind === "enter") document.title = `${state.release.title} · Build Party`;
  }, [state]);

  const play = (release: ReleaseDto) => {
    void import("../world/WorldScreen"); // warm the engine chunk while the picker is up
    setState(hasPickedProfile() ? { kind: "enter", release } : { kind: "pick", release });
  };

  if (state.kind === "enter") {
    const r = state.release;
    return (
      <Suspense fallback={<div className="route-fallback" aria-busy="true" />}>
        <WorldScreen
          key={r.releaseId}
          person={{ ...person, role: "player" }}
          worldName={r.title}
          net={{ api: releaseApiClient(api, r.releaseId), worldId: r.worldId, config, onSession: (session) => pointAssetsAtRelease(session, r.releaseId) }}
        />
      </Suspense>
    );
  }

  return (
    <main className="join-page gal-play-page" data-testid="play-page">
      <div className="join-page__backdrop" aria-hidden="true" />
      {state.kind === "loading" && <div className="route-fallback" aria-busy="true" aria-label="Loading the game" />}
      {state.kind === "missing" && (
        <Notice testId="play-missing" title="This game isn't here" line="It may have been unpublished, or the link is wrong." />
      )}
      {state.kind === "error" && (
        <Notice title="We couldn't open this game" line={state.line}>
          <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
            Try again
          </Button>
        </Notice>
      )}
      {state.kind === "pick" && (
        <JoinCard
          worldName={state.release.title}
          ownerName={state.release.creatorName}
          role="player"
          fromPlayLink
          here={[]}
          initialName={person.name === "Guest" ? "" : person.name}
          initialLook={person.look}
          onJoin={async ({ name, look }) => {
            try {
              await saveProfile(api, name, look);
              markProfilePicked();
              setState({ kind: "enter", release: state.release });
            } catch (e) {
              toast(errorCopy(e));
            }
          }}
        />
      )}
      {state.kind === "card" && (
        <ReleaseSheet release={state.release} onPlay={() => play(state.release)} onRemix={() => setRemixOpen(true)} onTree={() => setTreeOpen(true)} />
      )}
      {state.kind === "card" && remixOpen && (
        <RemixDialog releaseId={state.release.releaseId} title={state.release.title} creatorName={state.release.creatorName} onClose={() => setRemixOpen(false)} />
      )}
      {state.kind === "card" && treeOpen && (
        <Dialog title="Family tree" onClose={() => setTreeOpen(false)} testId="play-lineage" wide>
          <LineageView load={() => branchingApi.releaseLineage(releaseId)} />
        </Dialog>
      )}
    </main>
  );
}

function Notice({ title, line, testId, children }: { title: string; line: string; testId?: string; children?: ReactNode }) {
  return (
    <div className="gal-play gal-play--notice" data-testid={testId}>
      <img className="gal-play__logo" src="/brand/logo-dark.svg" alt="Build Party" height={40} />
      <h1 className="gal-play__title">{title}</h1>
      <p className="gal-play__line">{line}</p>
      <div className="gal-play__actions">
        {children}
        <Button variant={children ? "quiet" : "primary"} onClick={() => navigate("/")}>
          Go to Home
        </Button>
      </div>
    </div>
  );
}

function ReleaseSheet({ release: r, onPlay, onRemix, onTree }: { release: ReleaseDto; onPlay: () => void; onRemix: () => void; onTree: () => void }) {
  const gone = !!r.unpublishedAt;
  const played = playedCopy(r.playCount);
  const remixed = remixedCopy(r.remixCount);
  return (
    <article className="gal-play" aria-labelledby="play-title">
      <Link href="/" className="gal-play__home" aria-label="Build Party home">
        <img src="/brand/logo-dark.svg" alt="" height={32} />
      </Link>
      <div className="gal-play__cover">
        <Cover seed={r.releaseId} title={r.title} url={gone ? null : r.thumbnail?.url} look={r.look ?? null} gone={gone} />
        {!gone && r.currentPlayers > 0 && (
          <span className="live-badge">
            <span className="live-dot" /> {r.currentPlayers} playing
          </span>
        )}
      </div>
      <h1 id="play-title" className="gal-play__title">
        {r.title}
      </h1>
      <p className="gal-play__by">by {r.creatorName}</p>
      {r.remixedFrom && (
        <p className="gal-play__meta">
          {remixedFromPrivate(r.remixedFrom) ? (
            "Remixed from a private world"
          ) : (
            <>
              Remixed from{" "}
          {r.remixedFrom.releaseId ? <Link href={playHref(r.remixedFrom.releaseId)}>{r.remixedFrom.title}</Link> : r.remixedFrom.worldId ? <Link href={`/w/${encodeURIComponent(r.remixedFrom.worldId)}`}>{r.remixedFrom.title}</Link> : <span>{r.remixedFrom.title}</span>}
            </>
          )}
        </p>
      )}
      {gone ? (
        <>
          <p className="gal-play__line" role="status">
            <strong>No longer available.</strong> Its creator unpublished this game, so it can't be played or remixed now.
          </p>
          <div className="gal-play__actions">
            <Button variant="primary" onClick={() => navigate("/")}>
              Go to Home
            </Button>
          </div>
        </>
      ) : (
        <>
          {r.description && <p className="gal-play__desc">{r.description}</p>}
          {(played || remixed) && <p className="gal-play__meta">{[played, remixed].filter(Boolean).join(" · ")}</p>}
          <div className="gal-play__actions">
            <Button variant="primary" size="lg" className="glow" onClick={onPlay} data-testid="play-start">
              Play
            </Button>
            {r.remixAllowed && (
              <Button onClick={onRemix} data-testid="play-remix">
                Remix
              </Button>
            )}
            <Button onClick={onTree} data-testid="play-lineage-open">
              Family tree
            </Button>
          </div>
        </>
      )}
    </article>
  );
}
