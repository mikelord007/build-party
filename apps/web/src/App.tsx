/**
 * Routes. The 3D engine (playcanvas) is only reachable through lazy imports, so Home stays light.
 *   /                Home
 *   /privacy, /safety  Guest information
 *   /sandbox         Offline single-player sandbox (internal dev route; join card first)
 *   /w/:id           A shared world on the server (live room)
 *   /play/:releaseId A published game: card, Play (release room, player role), Remix, family tree
 *   /join#token      Invite: inspect, pick name / look, redeem, enter (/join/:code kept for old links)
 *   /recover#token   Owner recovery link
 *   /dev/components  Static component gallery with fixtures
 */
import { Component, type ReactNode, Suspense, lazy, useEffect } from "react";
import { match, useLocation } from "./lib/router";
import { Announcer } from "./lib/announcer";
import { Toaster } from "./ui/primitives";
import { InfoPage } from "./routes/InfoPage";
import { Home } from "./routes/Home";
import { NotFound } from "./routes/NotFound";

const SandboxRoute = lazy(() => import("./routes/SandboxRoute"));
const WorldEntry = lazy(() => import("./routes/WorldEntry"));
const JoinRoute = lazy(() => import("./routes/WorldEntry").then((m) => ({ default: m.JoinRoute })));
const RecoverRoute = lazy(() => import("./routes/WorldEntry").then((m) => ({ default: m.RecoverRoute })));
const DevComponents = lazy(() => import("./routes/DevComponents"));
const PlayRoute = lazy(() => import("./gallery/PlayRoute"));

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    if (this.state.error)
      return (
        <main className="center-page" data-surface="paper">
          <div className="card">
            <img src="/brand/logo-light.svg" alt="Build Party" height={56} />
            <h1 className="card__title">Something broke on this page</h1>
            <p className="muted">Reloading usually fixes it. Your worlds are not affected.</p>
            <button className="btn btn--primary btn--lg" type="button" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </main>
      );
    return this.props.children;
  }
}

function useTitle(path: string) {
  useEffect(() => {
    document.title = path === "/privacy" ? "Privacy · Build Party"
      : path === "/safety" ? "Safety · Build Party"
      : path.startsWith("/dev") ? "Components · Build Party" : "Build Party";
  }, [path]);
}

export function App() {
  const { path } = useLocation();
  useTitle(path);
  let page: ReactNode;
  let m: Record<string, string> | null;
  if (path === "/") page = <Home />;
  else if (path === "/privacy" || path === "/safety") page = <InfoPage path={path} />;
  else if (path === "/sandbox") page = <SandboxRoute />;
  else if ((m = match("/w/:id", path))) page = <WorldEntry worldId={m.id!} />;
  else if ((m = match("/play/:releaseId", path))) page = <PlayRoute key={m.releaseId} releaseId={m.releaseId!} />;
  else if (path === "/join") page = <JoinRoute />;
  else if ((m = match("/join/:code", path))) page = <JoinRoute legacyCode={m.code!} />;
  else if (path === "/recover") page = <RecoverRoute />;
  else if (path === "/dev/components") page = <DevComponents />;
  else page = <NotFound />;
  return (
    <Boundary>
      <Suspense fallback={<div className="route-fallback" aria-busy="true" />}>{page}</Suspense>
      <Announcer />
      <Toaster />
    </Boundary>
  );
}
